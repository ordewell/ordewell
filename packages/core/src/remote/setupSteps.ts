/**
 * What only the person can do before the setup helper works (ADR-0084 M13):
 * turn SSH on at the other machine and put both on one network. Ordewell shows
 * these and takes no action. Pure data, so any surface can show them.
 */
export interface SshSetupSteps {
  title: string;
  steps: readonly string[];
}

export const SSH_SETUP_STEPS: readonly SshSetupSteps[] = [
  {
    title: 'Turn SSH on at the other machine',
    steps: [
      'macOS: open System Settings, General, Sharing, and turn on Remote Login.',
      'Linux: install the OpenSSH server, then run: sudo systemctl enable --now sshd (the service is named ssh on Debian and Ubuntu).',
      'Windows: add OpenSSH Server in Settings, Optional features, then in PowerShell as administrator run: Start-Service sshd; Set-Service sshd -StartupType Automatic',
    ],
  },
  {
    title: 'Reach it over the network',
    steps: [
      'Put both machines on the same network, or on a VPN such as Tailscale and use the name or address it gives.',
      'Never open port 22 to the internet.',
    ],
  },
];
