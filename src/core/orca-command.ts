export function orcaCommand(): string {
  if (process.env.ORCA_CLI_COMMAND) return process.env.ORCA_CLI_COMMAND
  if (process.platform === 'darwin') return '/Applications/Orca.app/Contents/Resources/bin/orca'
  return process.platform === 'linux' ? 'orca-ide' : 'orca'
}
