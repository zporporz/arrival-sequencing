const supportedSources = new Set(['NG', 'NAVIGRAPH', 'JEPPESEN']);

export function validateLittleNavmapSource(value) {
  const source = String(value ?? '').trim();
  if (!supportedSources.has(source.toUpperCase())) {
    throw new Error(`Unexpected navdata source ${source || 'UNKNOWN'}; expected NG, NAVIGRAPH or JEPPESEN`);
  }
  return source;
}
