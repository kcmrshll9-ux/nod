import { spawn } from 'node:child_process';
import { readdir, rm } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { compareWindowsVersions, windowsPublisher } from '../windows-update-security.mjs';

export async function clearInstalledWindowsUpdates(directory, version) {
  const names = await readdir(directory).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  for (const name of names)
    if (/^\d+\.\d+\.\d+$/.test(name) && name.localeCompare(version, 'en', { numeric: true }) <= 0)
      await rm(join(directory, name), { recursive: true, force: true });
}

export function windowsInstallCommand({
  directory,
  appPath,
  pid,
  systemRoot = 'C:\\Windows',
  relaunch = true,
  version,
  currentVersion,
}) {
  if (compareWindowsVersions(version, currentVersion) <= 0)
    throw new Error('The Nod update is not newer than this app.');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Wait-Process -Id ([int]$env:NOD_UPDATE_PID) -Timeout 300 -ErrorAction SilentlyContinue',
    "$installerPath = Join-Path $env:NOD_UPDATE_DIRECTORY 'nod-Setup-x64.exe'",
    '$signature = Get-AuthenticodeSignature -LiteralPath $installerPath',
    '$certificate = $signature.SignerCertificate',
    "$trusted = $signature.Status -eq 'Valid' -and $certificate.GetNameInfo('SimpleName', $false) -eq $env:NOD_UPDATE_PUBLISHER -and @($certificate.EnhancedKeyUsageList.ObjectId) -contains $env:NOD_UPDATE_PUBLISHER_PROFILE",
    "if (-not $trusted) { throw 'The Nod update installer signature is invalid.' }",
    '$installerVersion = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($installerPath).ProductVersion',
    "if ($installerVersion -ne $env:NOD_UPDATE_VERSION) { throw 'The Nod update installer version does not match the selected release.' }",
    "if ([version]$installerVersion -le [version]$env:NOD_CURRENT_VERSION) { throw 'The Nod update is not newer than this app.' }",
    `$installer = Start-Process -FilePath $installerPath -ArgumentList ('/S /D=' + $env:NOD_UPDATE_TARGET) -Wait -PassThru`,
    'if ($installer.ExitCode -ne 0) { exit $installer.ExitCode }',
    "if ($env:NOD_UPDATE_RELAUNCH -eq '1') { Start-Process -FilePath (Join-Path $env:NOD_UPDATE_TARGET 'nod.exe') }",
  ].join('\n');
  return {
    command: win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    env: {
      NOD_UPDATE_PID: String(pid),
      NOD_UPDATE_DIRECTORY: directory,
      NOD_UPDATE_TARGET: win32.dirname(appPath),
      NOD_UPDATE_RELAUNCH: relaunch ? '1' : '0',
      NOD_UPDATE_VERSION: version,
      NOD_CURRENT_VERSION: currentVersion,
      NOD_UPDATE_PUBLISHER: windowsPublisher.name,
      NOD_UPDATE_PUBLISHER_PROFILE: windowsPublisher.profile,
    },
  };
}

export function startWindowsInstall(options) {
  const { command, args, env } = windowsInstallCommand(options);
  return new Promise((resolve, reject) => {
    const launcher = spawn(
      command,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:NOD_UPDATE_POWERSHELL -WindowStyle Hidden -ArgumentList $env:NOD_UPDATE_ARGUMENTS",
      ],
      {
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          ...env,
          NOD_UPDATE_POWERSHELL: command,
          NOD_UPDATE_ARGUMENTS: args.join(' '),
        },
      },
    );
    launcher.once('error', reject);
    launcher.once('exit', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`Nod could not start the Windows installer (${code}).`)),
    );
  });
}
