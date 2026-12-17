import { spawn } from 'node:child_process';
import process from 'node:process';

/**
 * Morse's own toast identity. Windows renders toasts under a registered
 * Start Menu app id; unpackaged apps register one by writing
 * `HKCU\Software\Classes\AppUserModelId\<aumid>` (no admin rights needed).
 * The VS Code / PowerShell ids below are fallbacks for systems where the
 * registry write fails.
 */
const MORSE_TOAST_AUMID = 'supanadit.morse';

const TOAST_AUMID_CANDIDATES = [
  MORSE_TOAST_AUMID,
  'Microsoft.VisualStudio.Code',
  'Microsoft.VisualStudio.Code.Insiders',
  'VSCodium',
].join(';');

const POWERSHELL_TOAST_SCRIPT = `
$ErrorActionPreference = 'Stop'
$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$regKey = 'HKCU:\\Software\\Classes\\AppUserModelId\\${MORSE_TOAST_AUMID}'
New-Item -Path $regKey -Force | Out-Null
Set-ItemProperty -Path $regKey -Name 'DisplayName' -Value 'Morse'
if ($env:MORSE_NOTIF_ICON) {
  Set-ItemProperty -Path $regKey -Name 'IconUri' -Value $env:MORSE_NOTIF_ICON
}
$template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$texts = $template.GetElementsByTagName('text')
$null = $texts.Item(0).AppendChild($template.CreateTextNode($env:MORSE_NOTIF_TITLE))
$null = $texts.Item(1).AppendChild($template.CreateTextNode($env:MORSE_NOTIF_BODY))
foreach ($aumid in ($env:MORSE_NOTIF_AUMIDS -split ';')) {
  if (-not $aumid) { continue }
  try {
    $toast = [Windows.UI.Notifications.ToastNotification]::new($template)
    try {
      $toast.Tag = 'morse'
      $toast.Group = 'morse'
    } catch {}
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($toast)
    exit 0
  } catch {
    continue
  }
}
$fallback = [Windows.UI.Notifications.ToastNotification]::new($template)
try {
  $fallback.Tag = 'morse'
  $fallback.Group = 'morse'
} catch {}
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($fallback)
`;

export interface OsNotificationOptions {
  /** Absolute path to the app icon shown next to the notification. */
  iconPath?: string;
}

/**
 * Fire a native OS notification (Windows toast, macOS Notification Center,
 * Linux desktop notification). Best-effort: failures are swallowed so
 * notifications can never break the extension host.
 */
export function sendOsNotification(
  title: string,
  message: string,
  options?: OsNotificationOptions,
): void {
  try {
    switch (process.platform) {
      case 'win32':
        notifyWindows(title, message, options?.iconPath);
        break;
      case 'darwin':
        notifyDarwin(title, message);
        break;
      case 'linux':
        notifyLinux(title, message);
        break;
      default:
        break;
    }
  } catch {
    // Notifications are best-effort
  }
}

function notifyWindows(
  title: string,
  message: string,
  iconPath?: string,
): void {
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-WindowStyle',
      'Hidden',
      '-Command',
      POWERSHELL_TOAST_SCRIPT,
    ],
    {
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        MORSE_NOTIF_TITLE: title,
        MORSE_NOTIF_BODY: message,
        MORSE_NOTIF_AUMIDS: TOAST_AUMID_CANDIDATES,
        ...(iconPath ? { MORSE_NOTIF_ICON: iconPath } : {}),
      },
    },
  );
  child.on('error', () => {
    // No OS notification available — ignore
  });
}

function notifyDarwin(title: string, message: string): void {
  const child = spawn(
    'osascript',
    [
      '-e',
      `display notification ${appleScriptString(message)} with title ${appleScriptString(title)}`,
    ],
    { stdio: 'ignore' },
  );
  child.on('error', () => {
    // No OS notification available — ignore
  });
}

function notifyLinux(title: string, message: string): void {
  const child = spawn(
    'notify-send',
    [
      '-a',
      'Morse',
      '-h',
      'string:x-canonical-private-synchronous:morse',
      title,
      message,
    ],
    {
      stdio: 'ignore',
    },
  );
  child.on('error', () => {
    // notify-send not installed — ignore
  });
}

function appleScriptString(value: string): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}
