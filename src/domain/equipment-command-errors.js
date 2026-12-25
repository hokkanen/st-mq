/** Only these authored, known-unsent outcomes cross the equipment API/UI boundary. */
export const EQUIPMENT_COMMAND_ERRORS = Object.freeze({
  DEHUMIDIFIER_RESTART_WAITING: 'The On request was not sent. Wait five minutes after confirmed native Off, then try again.',
  DEHUMIDIFIER_POWER_EVIDENCE_REQUIRED: 'The On request was not sent. Wait for fresh native power reports before trying again.',
  EQUIPMENT_COMMAND_WAIT_EXPIRED: 'The request was not sent because recording did not catch up in time. Try again shortly.',
  EQUIPMENT_COMMAND_RECORDING_FAILED: 'The request was not sent because an observation could not be saved. Check recording status.',
  DOOR_COMMAND_PENDING: 'The request was not sent because the same door request is already waiting for its reported state. Wait up to a minute before trying again.',
  EQUIPMENT_COMMAND_CANCELLED: 'The request was not sent because the device state, connection or control request changed. Check its current state before trying again.',
});

export function unsentEquipmentCommand(cause, expired = false) {
  const code = cause?.code === 'MQTT_STORAGE_FAILED' ? 'EQUIPMENT_COMMAND_RECORDING_FAILED'
    : expired || cause?.code === 'MQTT_STORAGE_PENDING' ? 'EQUIPMENT_COMMAND_WAIT_EXPIRED' : 'EQUIPMENT_COMMAND_CANCELLED';
  return Object.assign(new Error(EQUIPMENT_COMMAND_ERRORS[code]), { code, statusCode: 409, sent: false });
}
