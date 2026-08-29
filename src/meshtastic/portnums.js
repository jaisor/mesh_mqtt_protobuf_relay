import {
  ATAK, Admin, Mesh, Mqtt, PaxCount, PowerMon, RemoteHardware,
  Portnums, StoreForward, Telemetry, Xmodem,
} from '@meshtastic/protobufs';

export const PortNum = Portnums.PortNum;

/**
 * How the `payload` bytes of a Data message should be interpreted, per portnum.
 *
 * `kind: 'message'` payloads are decoded into an editable object, so rules can
 * reach individual fields (`payload.latitude_i`). `kind: 'text'` payloads become
 * a plain string on `payload.text`. Anything not listed stays opaque bytes and is
 * relayed untouched.
 */
const REGISTRY = {
  [PortNum.TEXT_MESSAGE_APP]: { kind: 'text', name: 'Text' },
  [PortNum.DETECTION_SENSOR_APP]: { kind: 'text', name: 'DetectionSensor' },
  [PortNum.RANGE_TEST_APP]: { kind: 'text', name: 'RangeTest' },
  [PortNum.ALERT_APP]: { kind: 'text', name: 'Alert' },

  [PortNum.POSITION_APP]: { kind: 'message', name: 'Position', schema: Mesh.PositionSchema },
  [PortNum.NODEINFO_APP]: { kind: 'message', name: 'User', schema: Mesh.UserSchema },
  [PortNum.ROUTING_APP]: { kind: 'message', name: 'Routing', schema: Mesh.RoutingSchema },
  [PortNum.ADMIN_APP]: { kind: 'message', name: 'AdminMessage', schema: Admin.AdminMessageSchema },
  [PortNum.WAYPOINT_APP]: { kind: 'message', name: 'Waypoint', schema: Mesh.WaypointSchema },
  [PortNum.TELEMETRY_APP]: { kind: 'message', name: 'Telemetry', schema: Telemetry.TelemetrySchema },
  [PortNum.TRACEROUTE_APP]: { kind: 'message', name: 'RouteDiscovery', schema: Mesh.RouteDiscoverySchema },
  [PortNum.NEIGHBORINFO_APP]: { kind: 'message', name: 'NeighborInfo', schema: Mesh.NeighborInfoSchema },
  [PortNum.MAP_REPORT_APP]: { kind: 'message', name: 'MapReport', schema: Mqtt.MapReportSchema },
  [PortNum.PAXCOUNTER_APP]: { kind: 'message', name: 'Paxcount', schema: PaxCount.PaxcountSchema },
  [PortNum.STORE_FORWARD_APP]: { kind: 'message', name: 'StoreAndForward', schema: StoreForward.StoreAndForwardSchema },
  [PortNum.REMOTE_HARDWARE_APP]: { kind: 'message', name: 'HardwareMessage', schema: RemoteHardware.HardwareMessageSchema },
  [PortNum.ATAK_PLUGIN]: { kind: 'message', name: 'TAKPacket', schema: ATAK.TAKPacketSchema },
  [PortNum.KEY_VERIFICATION_APP]: { kind: 'message', name: 'KeyVerification', schema: Mesh.KeyVerificationSchema },
  [PortNum.POWERSTRESS_APP]: { kind: 'message', name: 'PowerStressMessage', schema: PowerMon.PowerStressMessageSchema },
  [PortNum.TEXT_MESSAGE_COMPRESSED_APP]: { kind: 'message', name: 'Compressed', schema: Mesh.CompressedSchema },
  [PortNum.SERIAL_APP]: { kind: 'message', name: 'XModem', schema: Xmodem.XModemSchema },
};

export function payloadSpec(portnum) {
  return REGISTRY[portnum] ?? { kind: 'opaque', name: null };
}

/** Accepts `3`, `"3"` or `"POSITION_APP"` and returns the numeric portnum. */
export function toPortNum(value) {
  if (typeof value === 'number') return value;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text);
  const key = text.toUpperCase();
  if (key in PortNum) return PortNum[key];
  throw new Error(`unknown portnum: ${value}`);
}

/** Numeric portnum to its enum name, falling back to the number for unknowns. */
export function portNumName(value) {
  return PortNum[value] ?? value;
}
