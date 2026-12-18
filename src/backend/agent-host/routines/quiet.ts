// A run that found nothing the user needs to hear: its answer ends with a marker, so the run is
// kept but not told. After OpenMuse's quiet background passes (MIT, Copyright (c) 2026 OpenMuse
// Contributors, https://github.com/OpenMuseAgent/OpenMuse). Theirs opens the answer; here it
// closes it, since a run's output is every message of the turn and one cut short never gets there.

export const QUIET_MARKER = '[quiet]'

/** Added to the prompt of a routine that only tells of something found. */
export const QUIET_INSTRUCTION =
  'The user is notified when this routine has something to report. If this run found nothing new, ' +
  `nothing wrong and nothing that needs them, end your final message with a line that says only ` +
  `${QUIET_MARKER}, and they are not notified. Never do so when something failed, could not be ` +
  'checked or needs a decision.'

/** The output without its marker, and whether it had one: alone on the last line, in any case. */
export function splitQuiet(output: string | null): { quiet: boolean; output: string | null } {
  if (output === null) return { quiet: false, output }
  const text = output.trimEnd()
  const at = text.lastIndexOf('\n') + 1
  if (text.slice(at).trim().toLowerCase() !== QUIET_MARKER) return { quiet: false, output }
  return { quiet: true, output: text.slice(0, at).trimEnd() || null }
}
