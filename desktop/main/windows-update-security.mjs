const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export const windowsPublisher = Object.freeze({
  name: 'n8n GmbH',
  profile: '1.3.6.1.4.1.311.97.516399124.569093350.771684794.174905458',
});

function versionParts(value) {
  if (typeof value !== 'string' || !versionPattern.test(value))
    throw new Error('The Windows update version is invalid.');
  const parts = value.split('.').map(Number);
  if (parts.some((part) => !Number.isSafeInteger(part)))
    throw new Error('The Windows update version is invalid.');
  return parts;
}

export function compareWindowsVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < a.length; index++)
    if (a[index] !== b[index]) return Math.sign(a[index] - b[index]);
  return 0;
}
