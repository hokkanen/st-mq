import { createCauseLimit, errorCause } from './app/error-cause.js';
import { runtimeLog } from './app/runtime-log.js';
import { startupFailureDiagnostic } from './pairing/manager.js';
import { weatherAcquisitionIdentity } from './acquisition/weather-identity.js';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { backupDirectory } from './storage/backup-directory.js';
import { createBackupCatalog } from './storage/backup-catalog.js';
import { isDeepStrictEqual } from 'node:util';
import { Store } from './storage/store.js';
import { storageFailureCode } from './storage/write-health.js';
import { validateRuntimeInput } from './app/configuration-source.js';
import { loadConfig, configurationReader, configurationSource, configurationLoader } from './app/config.js';
import { Engine } from './app/engine.js';
import { createEquipmentTests } from './app/equipment-tests.js';
import { createWebAccess } from './app/web-access.js';
import { createHistoryRecovery } from './app/history-recovery.js';
import { startHistoryLearning } from './app/learning.js';
import { createChartService } from './app/chart-service.js';
import { prepareStorage } from './app/storage-paths.js';
import { createHeatingTransport } from './control/mqtt.js';
import { standaloneAuthority, stoppedControllerViewer } from './control/authority.js';
import { createRuntimeTiming } from './app/runtime-timing.js';
import { missedEffectiveDate, reconcileConfiguredContract } from './app/contract.js';
import { createConfigurationReviews, configurationRestartRequired, configurationValidationMessage } from './app/configuration-preview.js';

export async function start({ config = loadConfig(), readConfig = configurationReader(config),
  clock = Date.now, providerOptions = {}, mqttOptions = {}, pairContext = null, pairOptions = {},
  installSignalHandlers = true, shutdownSignal = null, startupTransaction = null, historyRecoveryOptions = {},
  storageRecoveryWaitsMs = [1000, 10_000, 60_000] } = {}) {
  const validateTopology = candidate => {
    validateRuntimeInput(candidate.input);
    if (!['standalone', 'mirror', 'pair'].includes(candidate.topology ?? 'standalone')) throw new Error('Invalid local topology');
    if (candidate.role !== undefined && !['master', 'slave'].includes(candidate.role)) throw new Error('Invalid local instance role');
    if ((candidate.topology ?? 'standalone') === 'standalone' && candidate.role === 'slave' && !pairContext)
      throw new Error('Standalone topology requires the master role');
  };
  validateTopology(config);
  const started = performance.now();
  const source = pairContext?.configurationSource ?? (readConfig === configurationReader(config) ? configurationSource(config) : null);
  let startupImport = null;
  if (config.addon && source && !pairContext) {
    startupImport = startupTransaction ?? await source.prepare({ startup: true });
    config = startupImport.config;
    validateTopology(config);
    await startupImport.persist();
  }
  runtimeLog.setLevel(config.logLevel ?? 'info');
  if (config.topology === 'pair' && !pairContext) {
    const { startPaired } = await import('./pairing/runtime.js');
    const app = await startPaired({ config, readConfig, clock, providerOptions, mqttOptions,
      startRuntime: start, installSignalHandlers, ...pairOptions });
    if (startupImport) await startupImport.complete().catch(() => {});
    return app;
  }
  // A slave never opens the live Store or constructs a controller. Mirror roles
  // come from local configuration; pair roles come from the pair supervisor.
  if (config.role === 'slave') {
    const { startReplica } = await import('./app/replica.js');
    const app = await startReplica({ config, clock, pairContext, installSignalHandlers });
    if (startupImport) {
      try { await startupImport.complete(); }
      catch { /* The retained import can be retried on restart. */ }
    }
    return app;
  }
  await prepareStorage(config);
  const store = new Store(config.dbPath);
  const runtimeTiming = createRuntimeTiming();
  let engine, webAccess, learning, chartService, commandTransport, replication, authority, historyRecovery, timer, closed = false, reloadPending = null;
  let runtimeUsable = true, starting = true, configurationResult = null;
  const configurationReviews = createConfigurationReviews({ clock });
  let authorityStopping = null, controlRevoked = false;
  const acquisitions = [];
  const canControl = () => !controlRevoked && (pairContext?.canControl?.() ?? true) && (authority?.canControl() ?? true);
  const requireRunning = () => {
    if (closed) throw new Error('The application is shutting down.');
    if (!canControl()) throw new Error('Control was withdrawn. This computer is read-only.');
  };
  const signalHandlers = new Map();
  let finishStartup, closePending = null, runtimeStopPending = null;
  const startupSettled = new Promise(resolve => { finishStartup = resolve; });
  const abortStartup = () => { void close().catch(() => { process.exitCode = 1; }); };
  const admitControllerError = createCauseLimit();
  function reportControllerError(error) {
    store.writeHealth.failure(error);
    const databaseBusy = error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 0xff);
    const cause = errorCause(error, 'controller_error'), stored = databaseBusy ? null : admitControllerError(cause);
    if (stored) {
      void store.runWrite(() => store.event('controller-error', { reason: 'controller-tick-failed', ...stored }, clock()))
        .catch(() => {});
    }
    // A failed write cannot reliably report itself with another database write.
    // Keep stderr useful without exposing arbitrary errors or private payloads.
    runtimeLog.error({ event: 'controller-error',
      reason: databaseBusy ? 'database-busy' : 'controller-tick-failed', ...cause, eventStored: false });
  }
  function close({ restore = true, preserveWebAccess = false } = {}) {
    if (closePending) return closePending;
    closed = true;
    engine?.beginShutdown({ restore: restore && canControl() });
    historyRecovery?.cancel();
    runtimeUsable = false;
    if (engine) engine.suspended = true;
    clearTimeout(timer);
    for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
    shutdownSignal?.removeEventListener('abort', abortStartup);
    closePending = (async () => {
      const errors = [];
      // A permanently unavailable disk must not make shutdown wait forever.
      // Rejected saves never permit commands; already committed restoration
      // duties remain on disk for the next authorized runtime.
      const storageDeadline = setInterval(() => {
        const waitingSince = store.writeQueueStatus().waitingSince;
        if (waitingSince !== null && Date.now() - waitingSince >= 5000) store.writeQueue.close();
        if (store.writerFailed && reloadPending) store.abandonWriterRecovery();
      }, 100);
      storageDeadline.unref?.();
      const attempt = async fn => { try { return await fn(); } catch (error) { errors.push(error); } };
      // Startup continuations see closed before using any newly acquired resource.
      await startupSettled;
      const replicationStopped = attempt(() => replication?.stop());
      await reloadPending?.catch(() => {});
      await authorityStopping?.catch(() => {});
      await attempt(() => historyRecovery?.close());
      await attempt(() => stopRuntime({ restore }));
      await attempt(() => authority?.close());
      await replicationStopped;
      await attempt(() => chartService?.close());
      if (!preserveWebAccess) await attempt(() => webAccess?.close());
      await attempt(() => store.close());
      clearInterval(storageDeadline);
      runtimeTiming.close();
      runtimeLog.flush();
      runtimeLog[errors.length ? 'error' : 'info']({ event: 'runtime-stopped', cleanupFailed: errors.length > 0 });
      if (errors.length) throw new AggregateError(errors, 'Application cleanup completed with errors; required restoration may remain pending.');
    })();
    return closePending;
  }
  function stopRuntime({ restore = true, deactivateOcpp = false } = {}) {
    engine?.beginShutdown({ restore: restore && canControl() });
    historyRecovery?.cancel();
    restore = restore && canControl();
    clearTimeout(timer);
    // Revocation starts before any slow feature cleanup. MQTT queues cannot wait
    // for a charging HTTP response before learning that this controller lost authority.
    const revoked = [];
    if (!restore) {
      const cancel = fn => { try { revoked.push(Promise.resolve(fn()).then(()=>null,error=>error)); } catch(error) { revoked.push(Promise.resolve(error)); } };
      cancel(() => commandTransport?.close());
      for (const acquisition of acquisitions.splice(0)) {
        cancel(() => acquisition.revoke?.());
        cancel(() => acquisition.close({ restore: false }));
      }
    }
    if (runtimeStopPending) {
      if (!revoked.length) return runtimeStopPending;
      const previous = runtimeStopPending;
      runtimeStopPending = (async () => {
        const results = await Promise.allSettled([previous, ...revoked]);
        const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : result.value instanceof Error ? [result.value] : []);
        if (errors.length) throw new AggregateError(errors, 'Runtime revocation completed with errors.');
      })();
      return runtimeStopPending;
    }
    runtimeStopPending = (async () => {
      const errors = [];
      const attempt = async fn => { try { return await fn(); } catch (error) { errors.push(error); } };
      await attempt(() => historyRecovery?.settled());
      // A process restart is a transport outage, not a change of charger mode.
      // Only an explicit integration change relinquishes native OCPP through
      // the old connection while its controller and write authority still exist.
      if (restore && deactivateOcpp) for (const acquisition of acquisitions)
        await attempt(() => acquisition.restoreOcpp?.());
      await engine?.automationChangePromise?.catch(() => {});
      await attempt(() => engine?.charging?.close());
      await attempt(() => engine?.garage?.close({ restore }));
      if (engine) engine.onTemporaryChange = null;
      await attempt(() => engine?.equipmentTests?.close({ restore }));
      // Always release manager timers even if its physical restoration failed.
      await attempt(() => engine?.equipmentTests?.close({ restore: false }));
      if (engine?.heatingTestBusy) await attempt(() => commandTransport?.close());
      await engine?.dispatchPending?.catch(() => {});
      await attempt(() => engine?.closeFireplace());
      await attempt(() => engine?.executor?.close?.({ restore }));
      // The stopped controller requests nothing; end its recorded phase while
      // write authority remains, so the next request starts a new interval.
      await attempt(() => engine && store.runWrite(() => {
        if (canControl()) engine.endControllerPhase(clock(), 'application-shutdown');
      }, { priority: 'control' }));
      await attempt(() => commandTransport?.close());
      for (const acquisition of acquisitions.splice(0)) await attempt(() => acquisition.close({ restore }));
      for (const error of await Promise.all(revoked)) if (error) errors.push(error);
      await attempt(() => learning?.close()); learning = null;
      await attempt(() => {
        if (!engine) return;
        // Ingress and feature flights have stopped. Save only confirmed history
        // endpoints, using the final recorder transaction and current authority.
        return store.runWrite(() => {
          if (canControl()) engine.charging?.flushLimiterHistory();
          return engine.recorder.flush(clock(), { force: true });
        });
      });
      commandTransport = null;
      if (errors.length) throw new AggregateError(errors, 'Runtime cleanup completed with errors; required restoration may remain pending.');
    })();
    return runtimeStopPending;
  }
  function revokeControl() {
    controlRevoked = true;
    runtimeUsable = false;
    if (engine) engine.suspended = true;
    authorityStopping ??= stopRuntime({ restore: false });
    authorityStopping.catch(() => {});
    return authorityStopping;
  }
  async function createRuntime() {
    requireRunning();
    runtimeStopPending = null;
    // A paired handover carries current source identity independently of each
    // host's transport endpoint. Validate that binding before loading any
    // equipment permission, consumed vehicle evidence or restoration state.
    await pairContext?.activateMqttSources?.(config, store);
    requireRunning();
    await authority?.reconfigure(config.connections.mqtt);
    requireRunning();
    if (config.input === 'providers' && config.connections.mqtt?.address) {
      commandTransport = createHeatingTransport({ canControl });
    }
    await store.runWrite(() => { engine = new Engine({ store, config, clock, commandTransport, canControl,
      cacheIdentity:pairContext?.cacheIdentity?.() }); });
    // A missing replaceable learning checkpoint must not hold the application's
    // status, acquisition, manual controls or restoration behind full replay.
    engine.learningStartupPending = engine.workerLearning();
    engine.historyRecovery = historyRecovery;
    engine.runtimeTiming = runtimeTiming.status;
    // Load durable native-setting obligations before the first active dispatch.
    // MQTT connection and device publications remain asynchronous.
    const hasMqttObservations = Boolean(engine.charging?.mqttRoutes().length) || config.h66?.deviceId || config.deviceId
      || config.connections.teslamate?.enabled === true
      || engine.charging?.configuration?.chargers?.charger2?.enabled === true
      || Boolean(config.garage?.adapter?.stateTopic || config.garage?.adapter?.telemetryTopic || config.garage?.sender?.stateTopic)
      || config.connections.equipment?.devices?.length > 0;
    if (config.input === 'providers' && hasMqttObservations && config.connections.mqtt?.address) {
      const { startMqtt } = await import('./acquisition/mqtt.js');
      requireRunning();
      const acquisition = await startMqtt({ ...mqttOptions, engine, store, config,
        canControl });
      if (closed || !canControl()) {
        await acquisition.close({ restore: false });
        requireRunning();
      }
      acquisitions.push(acquisition);
      // A paired master opens its VIP frontend only after primary subscriptions
      // are acknowledged. The optional HA broker does not gate local operation.
      if (pairContext) await acquisition.ready();
      engine.equipment = acquisition.equipment ?? null;
      if (acquisition.equipment?.hasHeating) commandTransport.setHeatingRelay(acquisition.equipment.publishHeating, () => {
        const ids = acquisition.equipment.status(clock()).devices.filter(device => device.controls?.tariff).map(device => device.id).sort();
        const identities = ids.map(id => acquisition.equipment.signature(id));
        return ids.length && identities.every(Boolean) ? identities : null;
      });
      if (acquisition.equipment?.hasDhwr) commandTransport.setDhwrRelay(acquisition.equipment.publishDhwr,
        () => acquisition.equipment.signature('dhwr'));
      if (acquisition.h66) engine.setH66(acquisition);
      if (config.connections.tuya) {
        // Closed after the MQTT acquisition, whose restoration still needs it.
        const { startTuyaDehumidifier } = await import('./acquisition/tuya-dehumidifier.js');
        requireRunning();
        acquisitions.push(startTuyaDehumidifier({ connectMqtt: mqttOptions.connect,
          createDevice: mqttOptions.createDehumidifier, settings: config.connections.tuya,
          equipment: config.connections.equipment, connection: config.connections.mqtt, clock, canControl }));
      }
    }
    engine.equipmentTests = createEquipmentTests({ store, clock, getEquipment: () => engine.equipment,
      canControl: () => canControl() && config.input === 'providers' });
    engine.equipmentTests.tick();
  }
  async function startBackground() {
    requireRunning();
    await engine.update();
    // Start UI and conservative control before bounded historical reconstruction.
    learning = config.input !== 'simulated' ? startHistoryLearning({ store, config: engine.control }) : null;
    engine.onTemporaryChange = schedule;
    schedule();
  }
  let tickPending = null;
  function tick() {
    if (tickPending) return tickPending;
    const current = engine;
    const isCurrent = () => !closed && !reloadPending && runtimeUsable && current === engine && canControl();
    tickPending = current.update({ isCurrent }).catch(error => {
      // Shutdown/replacement cancels queued admission and unfinished learning.
      // Keep real storage failures and committed follow-up failures visible.
      if (error?.committed !== true && !isCurrent()
        && ['STORAGE_WRITE_CANCELLED', 'STORAGE_WRITE_STALE'].includes(error?.code)) return;
      throw error;
    }).finally(() => { tickPending = null; });
    return tickPending;
  }
  /** A computer without a clock battery can start behind its own records, as
   * after a power cut. Nothing may be recorded before them, so wait a while for
   * the time to be corrected before giving up. */
  async function firstTick() {
    for (const deadline = performance.now() + STARTUP_CLOCK_WAIT_MS;;) {
      requireRunning();
      try { return await tick(); }
      catch (error) {
        if (error?.code !== 'CONTROL_CLOCK_BEHIND' || performance.now() >= deadline) throw error;
        runtimeLog.warn({ event: 'startup-clock-behind' });
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
  }
  function schedule() {
    clearTimeout(timer);
    if (closed || reloadPending || !runtimeUsable || !canControl()) return;
    const now = clock();
    const next = Math.min(now + 60_000 - (now % 60_000), engine.nextTemporaryDeadline());
    timer = setTimeout(() => {
      if (closed || reloadPending || !runtimeUsable || !canControl()) return;
      void tick().catch(reportControllerError).finally(schedule);
    }, Math.max(1, next - now));
  }
  async function startProviderRuntime() {
    if (config.input === 'providers') {
      const { startProviders } = await import('./acquisition/providers.js');
      requireRunning();
      const provider = startProviders({ ...providerOptions, engine, store, config, clock, canControl });
      acquisitions.push(provider);
      await provider.ready;
    }
  }
  let storageRecoveries = 0, storageRecoveredAt = -Infinity;
  const onlyStorageFailed = error => error.errors ? error.errors.every(onlyStorageFailed) : storageFailureCode(error) !== null;
  /** A stopped writer thread: rebuild control from disk, as after a restart.
   * Nothing held by the old runtime reaches a device; its duties stay saved. */
  async function recoverStorage() {
    await startupSettled;
    while (reloadPending) await reloadPending.catch(() => {});
    if (closed || !runtimeUsable || !canControl() || !store.writerFailed) return;
    if (performance.now() - storageRecoveredAt >= 3_600_000) storageRecoveries = 0;
    runtimeUsable = false; engine.suspended = true;
    const attempt = async waitMs => {
      await stopRuntime({ restore: false }).catch(error => {
        // Its final saves cannot succeed. Any other failure may leave an owner alive.
        if (!onlyStorageFailed(error)) { storageRecoveries = storageRecoveryWaitsMs.length; throw error; }
      });
      for (const until = performance.now() + waitMs; performance.now() < until;) {
        requireRunning(); await new Promise(resolve => setTimeout(resolve, 50));
      }
      requireRunning();
      if (!await store.recoverWriter()) return false;
      await createRuntime(); await startProviderRuntime(); requireRunning();
      await store.runWrite(() => store.event('storage-writer-recovered', { attempt: storageRecoveries }, clock()));
      runtimeUsable = true;
      await startBackground();
      return !store.writerFailed;
    };
    reloadPending = (async () => {
      let recovered = false;
      while (!recovered && !closed && canControl() && storageRecoveries < storageRecoveryWaitsMs.length)
        recovered = runtimeUsable = await attempt(storageRecoveryWaitsMs[storageRecoveries++]).catch(() => false);
      storageRecoveredAt = performance.now();
      if (recovered || closed || !canControl()) return;
      await stopRuntime({ restore: false }).catch(() => {});
      runtimeLog.error({ event: 'storage-writer-recovery-failed' });
      await store.runWrite(() => store.event('storage-writer-recovery-failed', {}, clock())).catch(() => {});
    })();
    try { await reloadPending; } finally { reloadPending = null; schedule(); }
  }
  store.onWriterLost = () => { void recoverStorage().catch(reportControllerError); };
  const settingsReloadStatus = () => ({
    available: !closed && typeof readConfig === 'function' && runtimeUsable && canControl(),
    stopping: closed,
    busy: Boolean(reloadPending) || starting,
    // With the writer lost, the last complete status stays readable. A rebuilt
    // controller that never completed one can only report this reason.
    unavailable: closed || !runtimeUsable && !reloadPending && canControl()
      && !(store.writerFailed && (engine.latestStatus ?? engine.committedStatus)),
    configuration: config.configuration ?? { environment: config.addon ? 'home-assistant' : 'ubuntu' },
    access: webAccess?.status(),
    result: configurationResult,
    reason: closed ? 'The application is shutting down.' : store.writerFailed && !reloadPending
      ? 'Recording storage stopped and could not be recovered. Check storage, then restart the application.'
      : !runtimeUsable && !reloadPending
      ? 'Settings recovery failed. Restart the application after checking configuration.'
      : typeof readConfig === 'function'
        ? 'Applies configuration and reconnects providers. Input, listening addresses, ports and storage changes require restart.'
        : 'This computer has no reloadable configuration source.',
  });
  async function readCandidateConfiguration() {
    try {
      const transaction = source ? await source.prepare() : null;
      let next = transaction ? transaction.config : await readConfig();
      if (pairContext?.runtimeConfiguration) next = pairContext.runtimeConfiguration(next);
      return { next, transaction };
    } catch (error) {
      throw new Error(`Configuration could not be read or validated. ${source ? configurationValidationMessage(error) : 'Check the configuration file.'}`);
    }
  }
  async function previewSettings() {
    requireRunning();
    if (historyRecovery?.busy()) throw new Error('Wait for history recovery to finish before updating settings.');
    if (starting || reloadPending) throw Object.assign(new Error('The controller is restarting. Retry shortly.'), { statusCode: 409 });
    if (!runtimeUsable || typeof readConfig !== 'function') throw new Error(settingsReloadStatus().reason);
    const baseline = config;
    const { next, transaction } = await readCandidateConfiguration();
    requireRunning();
    if (baseline !== config || reloadPending) throw Object.assign(new Error('Settings changed during validation. Review the configuration again.'), { statusCode: 409 });
    const contract = engine.contract(), at = clock();
    const missedDate = next.priceSettings && next.input === config.input
      ? missedEffectiveDate(contract, reconcileConfiguredContract(contract, next.priceSettings, at), next.priceSettings, at) : null;
    return { ...configurationReviews.preview(baseline, next, transaction?.imported ?? false),
      notices: missedDate ? [`The rate effective date ${missedDate} has passed. The changed electricity rates will apply from the time you apply this configuration. Earlier days keep the previous rates.`] : [] };
  }
  async function reloadSettings(reviewId) {
    requireRunning();
    if (historyRecovery?.busy()) throw new Error('Wait for history recovery to finish before updating settings.');
    if (starting) throw new Error('The application is still starting. Retry shortly.');
    if (!runtimeUsable) throw new Error(settingsReloadStatus().reason);
    if (reloadPending) throw new Error('Settings are already being updated.');
    if (typeof readConfig !== 'function') throw new Error(settingsReloadStatus().reason);
    clearTimeout(timer);
    const operation = async () => {
      const { next, transaction } = await readCandidateConfiguration();
      requireRunning();
      if (reviewId !== undefined) configurationReviews.consume(reviewId, config, next, transaction?.imported ?? false);
      if (configurationRestartRequired(config, next).length)
        throw new Error('Input, topology, role, mirror, pair, network access or storage settings changed. Restart to apply these changes; no settings were updated.');
      const native = engine.h66Status?.();
      if (engine.heatingTestBusy || engine.dispatchPending || engine.executor.pending || engine.automationChangePending
        || engine.equipmentTests?.status().busy
        || native?.phase === 'test' || Object.values(native?.controls ?? {}).some(control => control.reason === 'A setting transition is in progress.'))
        throw new Error('Wait for the current heating operation or native setting test to finish before updating settings.');
      clearTimeout(timer);
      engine.onTemporaryChange = null;
      // Restore owned equipment settings through the old connections before any
      // broker or device changes can discard that restoration path.
      try {
        const caravan = await engine.equipment?.restoreCaravanProbes();
        if (caravan?.restorationPending) throw new Error('pending');
      } catch {
        engine.onTemporaryChange = schedule;
        throw new Error('Caravan power restoration is still pending. Settings were not updated; retry when the equipment is available.');
      }
      try {
        await engine.equipmentTests?.restore();
        const result = await engine.executor.restore({ now: clock(), reason: 'settings-reload' });
        if (result.restorationPending) throw new Error('pending');
      } catch {
        engine.onTemporaryChange = schedule;
        throw new Error('Heating restoration is still pending. Settings were not updated; retry when the equipment is available.');
      }
      requireRunning();
      const previous = config;
      const savedKeys = [`contract:${config.input}`, `automation:${config.input}`, 'providers:health', 'provider:market',
        'provider:weather', 'provider:observations', 'electricity:acquisition'];
      const previousState = savedKeys.map(key => [key, store.getState(key)]);
      let stopped = false, accessTransaction;
      // Reserve a newly needed listener before saving anything to Supervisor.
      try {
        accessTransaction = await webAccess.prepare(next);
        requireRunning();
        await transaction?.persist();
        requireRunning();
      } catch {
        await accessTransaction?.rollback();
        requireRunning();
        engine.onTemporaryChange = schedule;
        throw new Error('Configuration could not be saved or web access prepared. The import file was retained; no runtime settings were updated.');
      }
      runtimeUsable = false;
      try {
        const previousEasee = config.connections?.easee, nextEasee = next.connections?.easee;
        const deactivateOcpp = previousEasee?.charger_id !== nextEasee?.charger_id
          || !isDeepStrictEqual(previousEasee?.local_ocpp, nextEasee?.local_ocpp);
        await stopRuntime({ deactivateOcpp }); stopped = true;
        requireRunning();
        // A changed provider account/location must not reuse old current caches.
        // Keep unaffected providers' retry state, including shared rate limits.
        await store.runWrite(() => {
          const changed = key => !isDeepStrictEqual(next.connections?.[key], previous.connections?.[key]);
          const weatherChanged = weatherAcquisitionIdentity(previous.connections) !== weatherAcquisitionIdentity(next.connections);
          const marketChanged = changed('geoloc') || changed('entsoe') || changed('elering');
          const electricityChanged = changed('easee');
          const health = store.getState('providers:health') ?? {};
          for (const [name, reset] of [['weather', weatherChanged], ['outdoor', weatherChanged],
            ['market', marketChanged], ['easee', electricityChanged]]) if (reset) {
            if (['weather', 'outdoor'].includes(name)) health[name] = {
              acquisitionIdentity: weatherAcquisitionIdentity(next.connections),
              sourceBackoff: Object.fromEntries(Object.entries(health[name]?.sourceBackoff ?? {}).filter(([, value]) => value.shared === true)),
            };
            else delete health[name];
          }
          for (const [name, setting] of [['easee', 'easeeIntervalMs'], ['market', 'marketIntervalMs'],
            ['weather', 'weatherIntervalMs'], ['outdoor', 'outdoorIntervalMs']]) {
            const interval = next.acquisition?.[setting], state = health[name];
            if (interval !== previous.acquisition?.[setting] && Number.isFinite(interval)
              && state && !state.error && Number.isFinite(state.nextAttemptAt))
              state.nextAttemptAt = Math.min(state.nextAttemptAt, clock() + interval);
          }
          store.setState('providers:health', health);
          if (marketChanged) store.setState('provider:market', null);
          if (weatherChanged) store.setState('provider:weather', null);
          if (electricityChanged) store.setState('electricity:acquisition', null);
          if (weatherChanged || electricityChanged) {
            const observations = store.getState('provider:observations');
            if (Array.isArray(observations)) store.setState('provider:observations', observations.filter(row =>
              !(weatherChanged && ['fmi', 'openmeteo'].includes(row.source) || electricityChanged && row.source === 'easee')));
          }
        });
        config = next;
        runtimeLog.setLevel(config.logLevel ?? 'info');
        chartService?.configure(config.charts);
        configurationReviews.clear();
        await createRuntime();
        requireRunning();
        await startProviderRuntime();
        requireRunning();
        runtimeUsable = true;
        await startBackground();
        await accessTransaction.commit();
        requireRunning();
        configurationResult = null;
        try { configurationResult = await transaction?.complete() ?? null; }
        catch { configurationResult = { cleanupPending: true }; }
        requireRunning();
        await store.runWrite(() => store.event('settings-reloaded', { input: config.input }, clock()));
      } catch {
        await accessTransaction?.rollback();
        runtimeUsable = false;
        requireRunning();
        try { await stopRuntime(); }
        catch { stopped = false; }
        requireRunning();
        if (!stopped) {
          await store.runWrite(() => store.event('settings-reload-failed', { restored: false }, clock()));
          throw new Error('Settings teardown failed. Restart the application after checking options/config.');
        }
        await store.runWrite(() => { for (const [key, value] of previousState) store.setState(key, value); });
        config = previous;
        runtimeLog.setLevel(config.logLevel ?? 'info');
        chartService?.configure(config.charts);
        await webAccess.apply(previous);
        try {
          requireRunning();
          await createRuntime();
          requireRunning();
          await startProviderRuntime();
          requireRunning();
          runtimeUsable = true;
          await startBackground();
        } catch {
          runtimeUsable = false;
          requireRunning();
          await stopRuntime().catch(() => {});
          requireRunning();
          await store.runWrite(() => store.event('settings-reload-failed', { restored: false }, clock()));
          throw new Error('Settings update and runtime recovery failed. Restart the application after checking options/config.');
        }
        await store.runWrite(() => store.event('settings-reload-failed', { restored: true }, clock()));
        throw new Error('Settings could not be applied. The previous configuration was restored. Any saved Supervisor settings remain saved. Apply the reviewed configuration again.');
      }
    };
    reloadPending = operation();
    try { await reloadPending; }
    finally { reloadPending = null; schedule(); }
  }
  if (shutdownSignal?.aborted) abortStartup();
  else shutdownSignal?.addEventListener('abort', abortStartup, { once: true });
  if (installSignalHandlers && !closed) for (const signal of ['SIGTERM', 'SIGINT']) {
    const handler = () => { close().catch(() => { runtimeLog.error({ event: 'shutdown-error', reason: 'cleanup-failed' }); process.exitCode = 1; }); };
    signalHandlers.set(signal,handler); process.once(signal,handler);
  }
  try {
    requireRunning();
    if (!pairContext && config.input === 'providers' && config.connections.mqtt?.address) {
      authority = await standaloneAuthority({ config, clock, connect: mqttOptions.connect,
        onLoss: async () => {
          controlRevoked = true;
          if (engine) engine.suspended = true;
          // Invalidate pending reload continuations before cancelling providers.
          // The losing dashboard remains readable; it cannot reopen a runtime.
          authorityStopping = Promise.all([stopRuntime({ restore: false }), reloadPending?.catch(() => {})]);
          await authorityStopping;
        } });
      if (closed) throw new Error('The application is shutting down.');
      if (!authority.canControl()) {
        finishStartup();
        for (const [signal, handler] of signalHandlers) process.removeListener(signal,handler);
        await store.close();
        runtimeTiming.close();
        runtimeLog.flush();
        runtimeLog.info({ event: 'runtime-stopped', cleanupFailed: false });
        return await stoppedControllerViewer({ config, authority, clock, installSignalHandlers });
      }
    }
    // Reserve HTTP before constructing a controller, connecting MQTT or ticking.
    // A duplicate launch must fail without touching equipment. API requests are
    // held by settingsReloadStatus().busy until startup has completed.
    chartService = createChartService({ store, ...config.charts, clock, warmCache: false, projectionCachePath: config.dbPath,
      cacheIdentity:pairContext?.cacheIdentity?.() });
    const backupCatalog = createBackupCatalog({ getConfig: () => config, clock });
    historyRecovery = createHistoryRecovery({ store, getEngine: () => engine, canControl,
      ready: () => !closed && !starting && !reloadPending && runtimeUsable,
      getBackupCatalog: options => backupCatalog.list(options), pairContext, clock, ...historyRecoveryOptions });
    webAccess = createWebAccess({ config, clock, topology: config.topology, role: config.role, getEngine: () => engine, store, chartService,
      getDatabaseExportDirectory: () => backupDirectory(config), backupCatalog,
      syncStatus: () => replication?.status() ?? null,
      pairContext,
      historyRecovery,
      controlAuthority: authority,
      reloadSettings: typeof readConfig === 'function' ? reloadSettings : null,
      previewSettings: typeof readConfig === 'function' ? previewSettings : null, settingsReloadStatus,
      staticDir: resolve(dirname(fileURLToPath(import.meta.url)), '../dist') });
    await webAccess.start();
    requireRunning();
    if (store.path !== ':memory:') await store.startWriter();
    await createRuntime();
    await historyRecovery.initialize();
    engine.historyRecovery = historyRecovery;
    requireRunning();
    if (canControl()) await firstTick();
    requireRunning();
    if (canControl()) await startProviderRuntime();
    requireRunning();
    // Background work follows the initial control tick and provider startup.
    learning = canControl() && config.input !== 'simulated' ? startHistoryLearning({ store, config: engine.control }) : null;
    if (config.topology === 'mirror' && config.role === 'master') {
      const { ReplicationService } = await import('./replication/service.js');
      requireRunning();
      replication = new ReplicationService({ dbPath: store.path, config: config.mirror, onYield: () => store.runWrite(() => {}),
        onStorage: operation => store.runStorageTask(operation), managedCheckpoints: Boolean(store.walMaintenance) });
      replication.start();
    }
    if (startupImport) {
      try { configurationResult = await startupImport.complete(); }
      catch { configurationResult = { cleanupPending: true }; }
    }
    requireRunning();
    // Seed the complete committed status before public requests can race the
    // next background save, including source recovery during provider startup.
    await engine.initializeCommittedStatus({ signal: shutdownSignal, isCurrent: () => !closed && canControl() });
    requireRunning();
    starting = false;
    chartService.startWarming();
    authority?.start();
    engine.onTemporaryChange = schedule;
    schedule();
    runtimeLog.info({ event: 'ready', input: config.input, environment: engine.environment(),
      role: config.role, canControl: canControl(), startupMs: Math.round(performance.now() - started) });
    finishStartup();
    return { store, get engine() { return engine; }, get server() { return webAccess.server; }, webAccess, historyRecovery, mirror: replication, close, reloadSettings, previewSettings, revokeControl };
  } catch (error) {
    finishStartup();
    try { await close(); } catch (cleanupError) { error.cleanupError = cleanupError; }
    throw error;
  }
}

const STARTUP_CLOCK_WAIT_MS = 120_000;
const SUPERVISOR_STARTUP_WAIT = { timeoutMs: 120_000, retryMs: 2_000 };

// Only configuration preparation failures enter recovery. Once runtime startup
// begins, storage, authority and equipment failures retain their normal handling.
export async function launch({ env = process.env, cwd = process.cwd(), source = configurationLoader(env, cwd, { startupWait: SUPERVISOR_STARTUP_WAIT }),
  installSignalHandlers = true, ...runtimeOptions } = {}) {
  let transaction;
  try {
    transaction = await source.prepare({ startup: true });
    await transaction.persist();
  } catch (error) {
    const { startConfigurationRecovery } = await import('./app/configuration-recovery.js');
    return startConfigurationRecovery({ source, error, env, installSignalHandlers });
  }
  return start({ ...runtimeOptions, config: transaction.config, startupTransaction: transaction, installSignalHandlers });
}

function invokedAsMain() {
  try { return process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1])); }
  catch { return false; }
}
if (invokedAsMain()) {
  launch().catch(error => {
    const diagnostic = startupFailureDiagnostic(error, error?.code ?? 'runtime_failed');
    runtimeLog.error({ ...diagnostic, event: 'startup-error',
      ...(diagnostic.reason === 'peer_protocol_failed' ? { reason: 'runtime-startup-failed' } : {}),
      ...(error?.code === 'EADDRINUSE' ? { reason: 'listen-port-unavailable',
        message: 'EADDRINUSE: the port is already in use. Stop the existing ST-MQ process or service, or set a different STMQ_PORT.' } : {}),
    });
    process.exitCode = 1;
  });
}
