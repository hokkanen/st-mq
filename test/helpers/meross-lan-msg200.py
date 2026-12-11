import ast
import asyncio
import importlib.util
import json
import re
from pathlib import Path
import shutil
import sys
from types import SimpleNamespace as NS
import tempfile

sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('installer', ROOT / 'scripts/apply-meross-lan-msg200.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)
fixture = ROOT / 'test/fixtures/meross-lan-6.0.4'
original = (fixture / 'garagedoor.py').read_bytes()
patched = installer.patched_source(original)
tree = ast.parse(re.sub(rb"(?m)^(        )type [^\n]+", rb"\1pass", patched))
helper = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == 'stmq_garage_command_state')
garage = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == 'GarageDoor')
method = next(n for n in garage.body if isinstance(n, ast.AsyncFunctionDef) and n.name == 'async_request_position')
config_mixin = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == 'StmqGarageConfigMixin')
mc = NS(KEY_PAYLOAD='payload', KEY_STATE='state', KEY_OPEN='open', KEY_EXECUTE='execute', KEY_CHANNEL='channel', METHOD_SET='SET')
scope = {'mc': mc}
exec(compile(ast.Module(body=[helper, method], type_ignores=[]), 'reviewed-garage-method', 'exec'), scope)
select = scope['stmq_garage_command_state']
payload = [{'channel': 1, 'open': 0}, {'channel': 2, 'open': 1}, {'channel': 3, 'open': 1}, 1]
assert select(payload, 2) == {'channel': 2, 'open': 1, 'execute': 1}
assert 'execute' not in payload[1]
assert select([{'channel': 2, 'open': 1, 'execute': 0}, 1], 2)['execute'] == 0
assert select({'channel': 0, 'open': 0, 'execute': 1}, 0)['open'] == 0
assert select([{'channel': 1, 'open': 0, 'execute': 1}], 1)['open'] == 0
for bad in [[], [1], [{'channel': 1, 'open': 0}], [{'channel': 2, 'open': 1}] * 2,
            {'channel': 1, 'open': 1}, {'channel': 2, 'open': None}, {'channel': 2, 'open': True}]:
    try:
        select(bad, 2)
    except ValueError:
        pass
    else:
        raise AssertionError('Ambiguous/wrong contact accepted')


class Index(dict):
    value = 2


class Namespace(str):
    key = 'config'


async def exercise(action, contact):
    schedules = []
    async def request(payload):
        assert payload == {'open': action}
        return NS(payload={'state': [{'channel': 1, 'open': 1-contact}, {'channel': 2, 'open': contact}, 1]})
    entity = NS(parent=NS(last_rx_epoch=100), index=Index(channel=2),
                async_request_payload=request,
                doorOpenDuration=NS(native_value=18), doorCloseDuration=NS(native_value=22),
                is_closed=None, is_opening=False, is_closing=False, _transition_cancel=lambda: None,
                _transition_callback=lambda: None, _async_transition_end_callback=lambda: None,
                schedule_callback=lambda delay, callback: schedules.append(delay), flush_state=lambda: None)
    await scope['async_request_position'](entity, action)
    assert entity.is_closed is (not contact)
    assert entity.is_opening is bool(action)
    assert entity.is_closing is (not bool(action))
    assert schedules == [0.9, 18 if action else 22]


asyncio.run(exercise(1, 0))
asyncio.run(exercise(0, 1))


class OriginalListMixin:
    async def async_request_value(self, value):
        return 'original-fallback'


exec(compile(ast.Module(body=[config_mixin], type_ignores=[]), 'reviewed-config-mixin', 'exec'), scope)


async def config_write():
    calls = []
    async def request(*args):
        calls.append(args)
        return True
    class Config(scope['StmqGarageConfigMixin'], OriginalListMixin):
        pass
    entity = Config()
    entity.parent = NS(async_request=request)
    updates = []
    entity.update_device_value = updates.append
    entity.ns = Namespace('Appliance.GarageDoor.MultipleConfig')
    entity.index = Index(channel=2)
    for key, value in [('doorOpenDuration', 18000), ('doorCloseDuration', 22000), ('buzzerEnable', 1)]:
        entity.key_value = NS(payload=lambda value, key=key: {key: value})
        await entity.async_request_value(value)
        assert updates[-1] == value
        assert calls[-1] == (entity.ns, 'SET', {'config': {'channel': 2, key: value}})
    entity.ns = Namespace('Appliance.GarageDoor.Config')
    assert await entity.async_request_value(1) == 'original-fallback'
    assert len(calls) == 3


asyncio.run(config_write())
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp) / 'integration'
    (root / 'devices').mkdir(parents=True)
    shutil.copy(fixture / 'manifest.json', root / 'manifest.json')
    source = root / 'devices/garagedoor.py'
    source.write_bytes(original)
    assert installer.install(root, check=True)['status'] == 'ready'
    assert source.read_bytes() == original
    assert installer.install(root, Path(tmp) / 'backups')['restartRequired']
    assert source.read_bytes() == patched
    assert not installer.install(root)['restartRequired']
    source.write_bytes(original + b'\n# unreviewed\n')
    held = source.read_bytes()
    try:
        installer.install(root, Path(tmp) / 'backups')
    except ValueError:
        pass
    else:
        raise AssertionError('Unknown source was patched')
    assert source.read_bytes() == held
    source.write_bytes(original)
    manifest = json.loads((root / 'manifest.json').read_text())
    for version in ['5.8.0', '6.0.0', '6.0.2', '6.0.3', '6.0.5']:
        manifest['version'] = version
        (root / 'manifest.json').write_text(json.dumps(manifest))
        for content in [original, patched]:
            source.write_bytes(content)
            try:
                installer.install(root, Path(tmp) / 'backups')
            except ValueError:
                pass
            else:
                raise AssertionError('Unsupported version was accepted')
            assert source.read_bytes() == content
    manifest['version'] = '6.0.4'
    manifest['requirements'].append('fixture-unreviewed-dependency')
    (root / 'manifest.json').write_text(json.dumps(manifest))
    try:
        installer.install(root, Path(tmp) / 'backups')
    except ValueError:
        pass
    else:
        raise AssertionError('Unreviewed dependencies were accepted')
    assert source.read_bytes() == patched
print('Meross LAN matching-channel transitions, legacy acknowledgements and guarded installation passed')
