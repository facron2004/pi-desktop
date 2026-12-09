import type { PiCommand } from '@shared/types'

/**
 * What to print for a command.
 *
 * Pi names a skill command `skill:<name>`, and the flat list spelled that
 * namespace on every row (`/skill:pdf`). The list is a list of names, not of
 * namespaces: a skill is printed by its own name, and the row carries no level
 * word in front of it either — the glyph already says what kind of command it
 * is, and a column of `技能 /` reads as a second, repeated name. The namespace
 * stays in the command's `name`, because that is what Pi expands.
 */
const SKILL_NAMESPACE = 'skill:'

export function commandDisplayName(command: Pick<PiCommand, 'source' | 'name'>): string {
  if (command.source !== 'skill') return command.name
  return command.name.startsWith(SKILL_NAMESPACE) ? command.name.slice(SKILL_NAMESPACE.length) : command.name
}
