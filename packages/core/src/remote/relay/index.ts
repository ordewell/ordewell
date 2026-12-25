/**
 * The relay wire format (ADR-0088): the contract the relay Worker, the
 * daemon's relay link and the iOS app share. Pure encode, decode and validate
 * functions, held to protocol/vectors/wire.json.
 */
export { RELAY_CLOSE, RELAY_LIMITS, WireEncodeError, fromBase64url, isDisplayName, toBase64url } from './codec';
export type { WireError, WireResult } from './codec';
export {
  RELAY_ACTIONS, RELAY_AUTH_CONTEXT, RELAY_AUTH_HEADER, RELAY_PATHS, checkRelayAuthTime, decodeRelayAuth, encodeRelayAuth,
  relayAuthSigningString,
} from './auth';
export type { RelayAction, RelayAuth, RelayRole } from './auth';
export { FRAME_TAG, decodeRelayFrame, encodeRelayFrame } from './frames';
export type { ControlMessage, ControlType, RelayFrame, RelaySender } from './frames';
export { OFFICIAL_RELAY_URL, PAIRING_URI_PREFIX, decodePairingUri, encodePairingUri, relayHostOf, relayUrlProblem } from './pairing';
export type { PairingInvite } from './pairing';
export { TYPED_CODE_ALPHABET, TYPED_CODE_LENGTH, groupTypedCode } from './typedCode';
export {
  DEVICES_FILE, E2E_DIR, IDENTITY_FILE, PAIRING_DIR, checkPendingPairing, decodeComputerIdentity, decodePairedPhones, decodePendingPairing,
  encodeComputerIdentity, encodePairedPhones, encodePendingPairing,
} from './records';
export type { ComputerIdentity, KeyPair, PairedPhone, PairedPhones, PendingPairing } from './records';
export {
  OFFICIAL_PUSH_URL, PUSH_KINDS, PUSH_NOTICE_BUCKET, decodePushMessage, decodePushNotice, encodePushMessage, encodePushNotice,
  isPushCredential,
} from './push';
export type { PushKind, PushMessage, PushNotice } from './push';
export { NOISE_PROLOGUE_LABELS, NOISE_PROTOCOLS } from './noise';
