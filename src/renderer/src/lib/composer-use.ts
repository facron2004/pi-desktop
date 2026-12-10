import type { AppLanguage } from '@shared/types'
import type { ComposerDraftUse } from './composer-drafts'
import { translate } from './i18n'

/**
 * The text a use chip contributes to the message that is sent.
 *
 * A skill or an extension that publishes a command is invoked by that command,
 * the same way the `/` list invokes it; a plugin without one is named in the
 * prompt, exactly as the marketplace's own door described it. The chip itself
 * stays in the box, so the reader's prompt is never mixed with text they did
 * not write.
 */
export function composerUseText(use: ComposerDraftUse, language: AppLanguage): string {
  if (use.command) return `/${use.command.name}`
  return translate(
    use.kind === 'skill'
      ? 'Use the {name} skill in this conversation.'
      : 'Use the {name} plugin in this conversation.',
    language
  ).replace('{name}', use.name)
}
