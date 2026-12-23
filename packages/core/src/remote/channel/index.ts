/**
 * What a paired phone and its computer say inside their Noise session
 * (ADR-0090): the daemon's own routes and session sockets, several at once,
 * over one ordered channel. Pure, with no socket, timer or crypto: the daemon's
 * relay link and the iOS app's session client each hold one end.
 */
export { CHANNEL_LIMITS, CHANNEL_VERSION, decodeChannelMessage, encodeChannelMessage, isChannelPath } from './messages';
export type { ChannelCloseCode, ChannelMessage, ChannelSender } from './messages';
export { ChannelRefusal, PhoneChannel } from './channel';
export type { CallRequest, ChannelEvent, ChannelOptions, ChannelViolation } from './channel';
