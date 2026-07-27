export function selectMp4PlaybackEngine(codec) {
  if (/^avc[13](?:\.|$)/i.test(codec || '')) return 'native';
  if (/^h(?:vc1|ev1)(?:\.|$)/i.test(codec || '')) return 'libavcodec';
  return 'unsupported';
}

export function selectHlsPlaybackEngine({
  hlsJsSupported,
  nativeHlsSupported,
}) {
  if (hlsJsSupported) return 'hlsjs';
  if (nativeHlsSupported) return 'native';
  return 'libavcodec';
}
