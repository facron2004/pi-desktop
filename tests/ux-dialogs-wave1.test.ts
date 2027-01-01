import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { translate } from '../src/renderer/src/lib/i18n'
import { summarizeApprovalInput } from '../src/renderer/src/components/ExtensionDialog'
import { archiveSessionKey } from '../src/shared/session-archive'

const read = (rel: string) => readFileSync(path.resolve(process.cwd(), rel), 'utf8')

test('reduced motion keeps .spin and .spinner visible and spinning', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  const start = globalCss.lastIndexOf('@media (prefers-reduced-motion: reduce)')
  assert.ok(start >= 0, 'global reduced-motion block is missing')
  const block = globalCss.slice(start, start + 600)
  assert.doesNotMatch(
    block,
    /\.spin,\s*\.spinner[\s\S]{0,80}display:\s*none/,
    'reduced motion must not hide .spin/.spinner with display: none'
  )
  assert.match(block, /\.spin\s*\{[\s\S]*?animation-iteration-count:\s*infinite\s*!important/)
  assert.match(block, /\.spinner\s*\{[\s\S]*?animation-iteration-count:\s*infinite\s*!important/)
})

test('ConfirmDialog footer keeps primary accent styling and visible cancel chip in both themes', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(
    globalCss,
    /\.modal--narrow \.modal__foot \.btn:not\(\.btn--danger\):not\(\.btn--primary\)\s*\{[\s\S]*?border-color:\s*var\(--border\)/
  )
  assert.match(
    globalCss,
    /\.modal--narrow \.modal__foot \.btn--primary\s*\{[\s\S]*?background:\s*var\(--accent\)[\s\S]*?color:\s*var\(--accent-contrast\)/
  )
})

test('composer image-chip flex shrink and OS drag-over styling are present in global.css', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(
    globalCss,
    /\.composer__bar > \.popover-wrap:has\(\.composer__image-chip\.model-chip\)\s*\{[\s\S]*?flex:\s*0 1 auto;[\s\S]*?min-width:\s*0;[\s\S]*?overflow:\s*hidden;/
  )
  assert.match(globalCss, /\.composer\[data-drag-over='true'\]/)
})

test('IM bot settings are a two-pane binding page: bot list, WeChat QR card, project and conversation rows, cancelable delete, and busy translated states', () => {
  const tsx = read('src/renderer/src/components/ImChannelSettings.tsx')
  const css = read('src/renderer/src/styles/remote-access-settings.css')

  assert.doesNotMatch(css, /var\(--warning\b|var\(--danger\b/, 'undefined --warning/--danger tokens remain')
  assert.match(css, /var\(--status-warning\)/)
  assert.match(css, /var\(--status-danger\)/)
  assert.doesNotMatch(css, /font-size:\s*\d+px/, 'raw pixel font-size remains in remote-access-settings.css')
  assert.match(css, /\.im-bots\b/)
  assert.match(css, /\.im-bot-row-button\b/)
  assert.match(css, /\.im-bot-row-button__glyph/)
  assert.match(css, /\.im-bot-card\b/)
  assert.match(css, /\.im-bot-bind__qr\b/)
  assert.match(css, /\.im-bot-bind__verify\b/)
  assert.match(css, /\.im-bot-row\b/)
  assert.match(css, /\.im-bot-hint\b/)
  assert.match(css, /\.settings-picker\b/)
  assert.doesNotMatch(css, /\.im-channel-/, 'the retired single-column form still styles the page')

  // The list is the page's first column; one bot's card is the second.
  assert.match(tsx, /className="im-bots__list" aria-label=\{t\('Bots'\)\}/)
  assert.match(tsx, /className="im-bot-row-button"[\s\S]{0,400}?data-state=\{stateOf\(channel\)\}/)
  assert.match(tsx, /<ImChannelLogo kind=\{channel\.kind\} size=\{16\} \/>/)
  // A WeChat bot is bound by scanning, and the renderer encodes the payload
  // itself because the channel hands over the code's content, not a picture.
  assert.match(tsx, /QRCode\.toDataURL\(payload/)
  assert.match(tsx, /className="im-bot-bind__qr"[\s\S]{0,160}?alt=\{t\('WeChat login QR code'\)\}/)
  assert.match(tsx, /data-login="verify"[\s\S]{0,400}?placeholder=\{t\('Verification code'\)\}/)
  assert.match(tsx, /loggingOut \? t\('Logging out…'\) : t\('Log out'\)/)
  // Feishu is bound by scan-to-create too; manual credentials stay as the fallback fold.
  assert.match(tsx, /QRCode\.toDataURL\(payload/)
  assert.match(tsx, /alt=\{t\('Feishu registration QR code'\)\}/)
  assert.match(tsx, /feishuRefreshQr/)
  assert.match(tsx, /<summary>\{t\('Use an existing Feishu app'\)\}<\/summary>[\s\S]{0,200}?<ConnectionDetails/)
  assert.match(tsx, /feishu: \{ appId: '', appSecret: '', allowedChatIds: \[\] \}/)

  // The project and conversation rows are the binding, not a separate form.
  assert.match(tsx, /t\('Working directory'\)/)
  assert.match(tsx, /t\('Driving conversation'\)/)
  assert.match(tsx, /selected\.binding\.workspaceId \? t\('Automatic — starts with the first message'\) : t\('Pick a project first'\)/)
  assert.match(tsx, /t\('The bot is connected with its app credentials'\)/)

  assert.match(tsx, /<SettingsSelect/)
  assert.match(tsx, /Confirm removal[\s\S]{0,240}setConfirmRemove\(''\)/)
  assert.match(tsx, /t\(result\.error \?\? 'Connection failed'\)/)
  assert.match(tsx, /testingId === selected\.id \? t\('Testing…'\) : t\('Test connection'\)/)
  assert.match(tsx, /removingId === selected\.id \? t\('Removing…'\) : t\('Confirm removal'\)/)
  assert.match(tsx, /togglingId === selected\.id \? `\$\{t\('Enable bot'\)\} · \$\{t\('Updating…'\)\}` : t\('Enable bot'\)/)
  assert.match(tsx, /busy \? t\('Saving…'\) : t\('Save'\)/)
  assert.match(tsx, /className="remote-access-error" role="alert"/)
  assert.match(tsx, /!channels\.length && !loaded[\s\S]{0,120}?t\('Loading…'\)/, 'an unread bot list must not say there are none')
  assert.match(tsx, /loaded && !error[\s\S]{0,160}?t\('No IM bots yet'\)/)
  assert.match(tsx, /className="im-bot-card im-bot-card--empty"/)
})

test('Popover respects defaultPrevented on arrows and DateTimeField/ColorField focus their dialog popovers', () => {
  const popover = read('src/renderer/src/components/Popover.tsx')
  const dateTime = read('src/renderer/src/components/DateTimeField.tsx')
  const colorPicker = read('src/renderer/src/components/ColorPicker.tsx')

  assert.match(
    popover,
    /if \(\['ArrowDown', 'ArrowUp', 'Home', 'End'\]\.includes\(event\.key\)\) \{[\s\S]{0,260}?if \(event\.defaultPrevented\) return/
  )
  assert.match(popover, /\[role="application"\]/)
  assert.match(dateTime, /className="datetime-field__popover"[\s\S]{0,40}?focusPanel/)
  assert.match(dateTime, /className="datetime-field"[\s\S]{0,120}?role="dialog"/)
  assert.match(colorPicker, /className="color-picker__popover"[\s\S]{0,40}?focusPanel/)
  assert.match(colorPicker, /className="color-picker" role="dialog"/)
})

test('ScheduledTasksDialog active tab selector, inline notice scroll, and translated run error are wired', () => {
  const css = read('src/renderer/src/styles/scheduled-tasks.css')
  const tsx = read('src/renderer/src/components/ScheduledTasksDialog.tsx')

  assert.doesNotMatch(css, /\.scheduled-detail__tab\[aria-selected='true'\]/)
  assert.match(css, /\.scheduled-detail__tab\[aria-pressed='true'\]/)
  assert.match(css, /\.scheduled-detail__tab\[aria-pressed='true'\]::after/)
  assert.match(tsx, /unsavedRef\.current\?\.scrollIntoView/)
  assert.match(tsx, /deleteConfirmRef\.current\?\.scrollIntoView/)
  assert.match(tsx, /className="scheduled-detail__record-error">\{t\(selectedTask\.lastError\)\}/)
})

test('settings is a page of the shell, not a dialog over it', () => {
  const screen = read('src/renderer/src/components/SettingsScreen.tsx')
  const app = read('src/renderer/src/App.tsx')
  const css = read('src/renderer/src/styles/global.css')
  // The dialog covered the conversation it was opened from; the page owns the
  // main column beside the sidebar, like the plugins and scheduled pages.
  assert.doesNotMatch(screen, /modal-layer/, 'the settings screen still draws the dialog layer')
  assert.doesNotMatch(screen, /aria-modal/, 'the settings screen still claims to be a modal')
  assert.match(screen, /className="settings-screen"/)
  assert.match(screen, /<h1 id="settings-title" className="settings-main__title">/)
  // Escape and the settings search belong to the page once it is on screen.
  assert.match(screen, /if \(event\.key === 'Escape' && !event\.defaultPrevented\)/)
  // It is one of the desk pages, which replace the conversation column.
  assert.match(app, /deskPage === 'scheduled' \?[\s\S]{0,160}<SettingsScreen initialPage=\{settingsPage\}/)
  assert.match(app, /setDeskPage\('settings'\)/)
  // …and it takes the whole window: the sidebar and the tools panel are not
  // drawn beside it, and the main column spans every track.
  assert.match(
    app,
    /deskPage === 'settings' \? null : \(\s*<ErrorBoundary scope="Sidebar"/,
    'the sidebar is still drawn beside the settings page'
  )
  assert.match(
    app,
    /concealed=\{panelConcealed \|\| deskPage === 'settings'\}/,
    'settings conceal the tools panel instead of unmounting it'
  )
  assert.match(
    css,
    /\.app\[data-desk='settings'\] > \.main \{[^}]*grid-column: 1 \/ -1;/,
    'the settings page does not span the shell'
  )
  // The pane replaces the title bar, which is where the window is dragged.
  assert.match(css, /\.app\[data-desk='settings'\] > \.main > \.titlebar \{\s*display: none;/)
  assert.match(css, /\.settings-screen \{[^}]*width: 100%;/)
  // The pane is an index, not a reading column: a narrow fixed column that
  // still holds the longest section label at every text size.
  assert.match(
    css,
    /\.settings-screen \{[^}]*grid-template-columns: 224px minmax\(0, 1fr\);/,
    'the settings pane widened back into a reading column'
  )
  // Opening Settings is an arrival, not a flash: the index pane fades in place
  // and the reading column rises on a soft ease-out. The house --ease is so
  // front-loaded that a whole-window page read stiff on it, so these beats use
  // ease-out and a longer duration instead. The screen itself never animates —
  // the UI suite reads its width the moment the nav appears — and its clip is
  // what keeps the column's 6px lift from flashing the desk page's scrollbar.
  assert.match(css, /\.settings-screen \{[^}]*overflow: clip;/, 'the settings screen does not clip its columns entrance')
  assert.match(css, /\.settings-pane \{\s*animation: fade var\(--dur-base\) ease-out;/, 'the settings pane does not fade in place on the soft beat')
  assert.match(css, /\.settings-main \{\s*animation: rise var\(--dur-slow\) ease-out;/, 'the settings page does not rise on the soft beat')
  assert.match(css, /\.settings-pane,\s*\.settings-main,[\s\S]{0,320}?animation: none !important;/, 'the platform preference does not stop the settings beats')
  assert.match(css, /html\[data-reduce-motion='true'\] \.settings-pane,[\s\S]{0,420}?animation: none !important;/, 'the app reduce-motion switch does not stop the settings beats')
  assert.doesNotMatch(css, /\.settings-screen \{[^}]*animation:/, 'the settings screen itself must not animate')
  // Going home is a pure dissolve, with pointer events off while the page is on
  // its way out: both columns fade on the fast beat with ease-in-out and no
  // travel (the old 6px drop read as the page being pulled down). The screen
  // owns that beat and only then calls `onClose`; the `Ctrl+,` chord asks it
  // through `closeSignal` instead of unmounting the page mid-animation. The
  // restored shell starts already faintly present (12%) and eases the rest of
  // the way in, so there is no empty beat and no hard cut.
  assert.match(css, /\.settings-screen\[data-closing='true'\] \{[^}]*pointer-events: none;/, 'the leaving settings page still takes pointer events')
  assert.match(css, /\.settings-screen\[data-closing='true'\] \.settings-pane,\s*\.settings-screen\[data-closing='true'\] \.settings-main \{\s*animation: fade-out var\(--dur-fast\) ease-in-out forwards;/, 'the settings columns do not dissolve on the fast beat')
  assert.doesNotMatch(css, /@keyframes settings-main-out/, 'the settings page still travels on its way out')
  assert.match(css, /\.app\[data-settings-return\] > \.main,[\s\S]{0,180}?animation: settings-return var\(--dur-fast\) ease-in-out;/, 'the restored shell does not ease back in')
  assert.match(css, /@keyframes settings-return \{[\s\S]{0,80}?opacity: 0\.12;/, 'the shell return starts from nothing instead of a faint presence')
  assert.match(app, /data-settings-return=\{settingsReturning \|\| undefined\}/, 'the app never marks the shell as returning')
  assert.match(app, /setSettingsReturning\(true\)/, 'closing settings does not start the shell return')
  assert.match(screen, /const requestClose = useCallback\(/, 'the settings screen has no single close door')
  assert.match(screen, /prefersReducedMotion\(\)/, 'reduce motion still waits for the exit beat')
  assert.match(screen, /data-closing=\{closing \|\| undefined\}/, 'the screen never marks itself as leaving')
  assert.match(screen, /if \(closeSignal === lastCloseSignal\.current\) return/, 'a shell close request is ignored')
  assert.match(app, /setSettingsCloseSignal\(\(value\) => value \+ 1\)/, 'the settings chord does not ask the screen to leave')
  assert.match(app, /closeSignal=\{settingsCloseSignal\}/, 'the close signal never reaches the settings screen')
  // A provider row is chrome, not content: its name and URL take no selection.
  const providersCss = read('src/renderer/src/styles/providers.css')
  assert.match(
    providersCss,
    /\.provider-row \{[^}]*user-select: none;/,
    'the provider row lets a drag select its labels'
  )
  assert.match(css, /\.settings-pane__top \{[^}]*app-region: drag;/)
  assert.match(css, /\.settings-back \{[^}]*app-region: no-drag;/)
  // A way back is a link, not a pill: the row is the hit area, but it paints no
  // surface in any state — a full-width gray bubble read as a selected card —
  // and hover only lifts the ink.
  assert.doesNotMatch(css, /\.settings-back \{[^}]*background:/, 'the back row paints a surface')
  assert.doesNotMatch(css, /\.settings-back:hover \{[^}]*background:/, 'hovering the back row paints a bubble')
  assert.match(css, /\.settings-back:hover \{\s*color: var\(--text\);/, 'hover does not lift the ink')
  // The pane reads as a preferences window: a way back to the app, the search,
  // then the sections under group headings.
  assert.match(screen, /className="settings-back"[\s\S]{0,200}t\('Back to app'\)/)
  assert.match(screen, /const NAV_GROUPS: \{ id: string; label: string; pages: SettingsPage\[\] \}\[\] = \[/)
  assert.match(screen, /className="settings-nav__group-label">\{t\(section\.label\)\}/)
  // The rows are pills inside the pane: the inline inset keeps the highlight
  // off the divider, so the sidebar has some air on its right edge.
  assert.match(css, /\.settings-nav \{[^}]*padding: var\(--sp-1\) var\(--sp-4\) var\(--sp-4\);/, 'the settings nav has no inline inset')
  assert.match(css, /\.settings-nav button \{[^}]*margin-inline: 0;/, 'a settings row still bleeds to the pane edge')
  assert.match(css, /\.settings-nav button \{[^}]*padding: var\(--sp-2\) var\(--sp-3\);/, 'a settings row does not carry its own horizontal padding')
  // A page's rows sit on one lifted surface under its heading.
  const shared = read('src/renderer/src/components/settings/SettingsShared.tsx')
  assert.match(shared, /className="settings-group__card"/)
  assert.match(css, /\.settings-group__card \{[^}]*border-radius: var\(--r-lg\);/)
})

test('AppearanceSettings fixes export/copy labels, mode toggle ARIA, and expands Advanced for search hits', () => {
  const appearance = read('src/renderer/src/components/settings/AppearanceSettings.tsx')
  const settingsDialog = read('src/renderer/src/components/SettingsScreen.tsx')

  assert.doesNotMatch(appearance, /Export this conversation as HTML/)
  assert.match(appearance, /title=\{t\('Export theme'\)\}[\s\S]{0,80}?aria-label=\{t\('Export theme'\)\}/)
  assert.match(appearance, /title=\{t\('Copy theme'\)\}[\s\S]{0,80}?aria-label=\{t\('Copy theme'\)\}/)
  assert.doesNotMatch(appearance, /role="radiogroup"/)
  assert.match(appearance, /className="appearance-mode-picker" role="group"/)
  assert.match(appearance, /aria-pressed=\{settings\.theme === 'system'\}/)
  assert.match(appearance, /aria-expanded=\{showAdvanced\}/)
  assert.match(appearance, /className="settings-item-row__title">\{t\('Desktop notifications'\)\}/)
  assert.match(settingsDialog, /<AppearanceSettings revealHit=\{hit\} \/>/)
  assert.match(appearance, /revealHit\?:\s*\{\s*text:\s*string;\s*seq:\s*number\s*\}/)
})

test('the agent page keeps full access open until the default is written', () => {
  const page = read('src/renderer/src/components/settings/AgentSettings.tsx')
  assert.match(page, /confirmLabel=\{savingPermission === 'full' \? 'Saving…' : 'Confirm'\}/)
  assert.doesNotMatch(page, /setConfirmFullAccess\(false\)\s*savePermission\('full'\)/, 'the question must not close before the write')
  assert.match(page, /savingPermission\s*\?\s*t\('Updating…'\)/)
  assert.match(page, /if \(choiceLocked\) return/)
  assert.match(page, /saveChoice\('model'/)
  assert.match(page, /saveChoice\('thinking'/)
  assert.match(page, /saveChoice\('plan'/)
  assert.match(page, /saveChoice\('title'/)
  assert.match(page, /savingKey === 'model' \? t\('Updating…'\)/)
})

test('the permission chip keeps full access open until the setting is written', () => {
  const picker = read('src/renderer/src/components/PermissionPicker.tsx')
  assert.match(picker, /confirmLabel=\{saving \? 'Saving…' : 'Confirm'\}/)
  assert.match(picker, /confirmBusy=\{saving\}/)
  assert.doesNotMatch(picker, /setConfirmFullAccess\(false\)\s*void save\('full'\)/, 'the question must not close before the write')
  assert.match(picker, /saving \? `\$\{t\('Agent permissions'\)\} · \$\{t\('Updating…'\)\}`/)
})

test('UsageSettings renders visible switch titles and error/retry state', () => {
  const usage = read('src/renderer/src/components/settings/UsageSettings.tsx')
  assert.match(usage, /className="settings-item-row__title">\{t\('Compact automatically'\)\}/)
  assert.match(usage, /className="settings-item-row__title">\{t\('Retry automatically'\)\}/)
  assert.match(usage, /savingAutoCompaction \? t\('Updating…'\) : t\('when the context window fills up'\)/)
  assert.match(usage, /savingAutoRetry \? t\('Updating…'\) : t\('on transient provider errors'\)/)
  assert.match(usage, /busy=\{savingAutoCompaction\}/)
  assert.match(usage, /busy=\{savingAutoRetry\}/)
  assert.match(usage, /role="alert"[\s\S]{0,240}?t\('Try again'\)/)
})

test('ShortcutsList claims Escape before dialog close and Settings search gets a focus ring', () => {
  const shortcuts = read('src/renderer/src/components/ShortcutsList.tsx')
  const focusCss = read('src/renderer/src/styles/base/focus.css')

  assert.match(shortcuts, /data-escape-clears=""/)
  assert.match(focusCss, /\.settings-nav__search,/)
})

test('EditProjectDialog submits on Enter, guards double-submit and mid-save close, keeps 3-state trust for edits, and asks about a new project after creating it', () => {
  const dialog = read('src/renderer/src/components/EditProjectDialog.tsx')
  assert.match(dialog, /onSubmit=\{\(event\) => \{[\s\S]{0,80}?handleSave\(\)/)
  assert.match(dialog, /if \(saving\) return/)
  assert.match(dialog, /const requestClose = \(\) => \{\s*if \(!saving\) onClose\(\)\s*\}/)
  assert.match(dialog, /useDialogFocus\(dialogRef, requestClose\)/)
  assert.match(dialog, /className="modal-layer" onMouseDown=\{requestClose\}/)
  assert.match(dialog, /className="icon-btn modal__close"[\s\S]{0,120}?disabled=\{saving\}[\s\S]{0,120}?onClick=\{requestClose\}/)
  assert.match(dialog, /type="submit"[\s\S]{0,80}?disabled=\{!hasFolders \|\| saving\}/)
  assert.match(dialog, /role="alert"/)
  // The create form asks for a folder, not for trust: the project exists first,
  // then ProjectTrustDialog asks about its own folder. An edit keeps the 3-way
  // control (`Use the default`, `Don't trust`, `Trust this workspace`).
  assert.match(dialog, /TRUST_OPTIONS[\s\S]{0,160}?'Use the default'[\s\S]{0,120}?"Don't trust"[\s\S]{0,120}?'Trust this workspace'/)
  assert.match(dialog, /\{!isCreate \? \(\s*<div className="project-edit__field">/)
  assert.match(dialog, /aria-labelledby="project-edit-trust-label"[\s\S]{0,700}?aria-pressed=\{active\}/)
  assert.match(dialog, /const nextTrust = trustForSave\(\)/)
  assert.match(dialog, /const trustForSave = \(\): boolean \| undefined =>\s*isCreate\s*\?\s*undefined/)
  assert.match(dialog, /onClose\(\)\s*if \(isCreate\) \{[\s\S]{0,220}?openTrustPrompt\(\{/)
  assert.match(dialog, /await updateSettings\([\s\S]{0,400}?if \(isCreate\) \{\s*await switchProject\(targetWorkspace\.path, \{ allowWhileRunning: true \}\)/)
})

test('ProjectTrustDialog guards saving, surfaces errors, and lets Use the default clear explicit trust', () => {
  const dialog = read('src/renderer/src/components/ProjectTrustDialog.tsx')
  assert.match(dialog, /state\.trustPrompt/)
  assert.match(dialog, /Trust this workspace\?/)
  assert.match(dialog, /const \[pending, setPending\] = useState<boolean \| 'default' \| null>\(null\)/)
  assert.match(dialog, /const saving = pending !== null/)
  assert.match(dialog, /pending === true \? t\('Saving…'\) : t\('Trust this workspace'\)/)
  assert.match(dialog, /pending === false \? t\('Saving…'\) : t\("Don't trust"\)/)
  assert.match(dialog, /pending === 'default' \? t\('Saving…'\) : t\('Use the default'\)/)
  assert.match(dialog, /const \[error, setError\] = useState\(''\)/)
  assert.match(dialog, /choose\(false\)/)
  assert.match(dialog, /choose\(undefined\)/)
  assert.match(dialog, /choose\(true\)/)
  assert.match(dialog, /disabled=\{saving\}/)
  assert.match(dialog, /className="memory-status" data-tone="error" role="alert"/)
  assert.match(dialog, /const requestClose = \(\) => \{\s*if \(!saving\) closeTrustPrompt\(\)\s*\}/)
  assert.match(dialog, /onClick=\{requestClose\}/)

  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /const ProjectTrustDialog = lazyDoor\(/)
  assert.match(app, /\{trustPrompt \? \(/)

  const store = read('src/renderer/src/store/useAppStore.ts')
  assert.match(store, /trustPrompt: null,/)
  assert.match(store, /async setWorkspaceTrust\(workspaceId, trust\) \{/)
  assert.match(store, /if \(typeof trust === 'boolean'\) updated\.trust = trust\s*else delete updated\.trust/)
})

test('RemoteAccessSettings, UpdateResultDialog, CommitDetailDialog, ModelList, and archived-settings fixes hold', () => {
  const remote = read('src/renderer/src/components/RemoteAccessSettings.tsx')
  assert.match(remote, /const \[pollError, setPollError\]/)
  assert.match(remote, /const \[actionError, setActionError\]/)
  assert.match(remote, /<ConfirmDialog[\s\S]{0,200}?Remove paired phone\?/)
  assert.match(remote, /const enabling = busy && action === null/)
  assert.match(remote, /busy=\{enabling\}/)
  assert.match(remote, /enabling\s*\?\s*t\('Updating…'\)/)
  assert.match(remote, /enabling \? `\$\{t\('Enable remote access'\)\} · \$\{t\('Updating…'\)\}`/)
  assert.match(remote, /action === 'pairing' \? 'Creating…' : 'Create pairing QR code'/)
  assert.match(remote, /confirmLabel=\{action === 'revoke' \? 'Removing…' : 'Remove'\}/)
  assert.match(remote, /confirmBusy=\{action === 'revoke'\}/)
  assert.doesNotMatch(remote, /setPendingRevoke\(null\)\s*void revoke/, 'the question must not close before the phone is removed')
  assert.match(remote, /showToast\(t\('Copied to clipboard'\)\)/)
  assert.match(remote, /className="remote-access-error" role="alert"/)

  const updateDialog = read('src/renderer/src/components/UpdateResultDialog.tsx')
  assert.match(updateDialog, /notice\.kind === 'error'\s*\?\s*t\(notice\.error\)/)

  const commitDetail = read('src/renderer/src/components/CommitDetailDialog.tsx')
  assert.match(commitDetail, /diffs\[file\.path\] && diffs\[file\.path\] !== 'error'/)
  assert.match(commitDetail, /Could not read the changes of this file\.[\s\S]{0,400}?Try again/)

  const modelList = read('src/renderer/src/components/models/ModelList.tsx')
  assert.match(modelList, /aria-controls=\{expanded \? detailsId : undefined\}/)

  const archived = read('src/renderer/src/components/ArchivedSessionsSettings.tsx')
  assert.match(archived, /className="archived-group__head"[\s\S]*?aria-expanded=\{open\}[\s\S]*?onClick=\{\(\) => toggle\(group\.key\)\}/)
  // The heading is a folder, its name, the count against the right edge, and
  // the fold caret — the shape of a file list, not of a disclosure triangle.
  assert.match(archived, /<Folder className="archived-group__icon"[\s\S]*?<span className="archived-group__name"/)
  assert.match(archived, /<span className="archived-group__name"[\s\S]*?<\/span>[\s\S]*?<span className="archived-group__count">[\s\S]*?group\.sessions\.length/)
  assert.match(archived, /<span className="archived-group__count">[\s\S]*?<\/span>[\s\S]*?<ChevronDown[\s\S]*?className="archived-group__caret"/)
  // The page is a list to search: a search field and two filters, then cards.
  assert.match(archived, /className="archive-toolbar"[\s\S]*?className="archive-search"/)
  assert.match(archived, /placeholder=\{t\('Search archived conversations'\)\}/)
  // The filters wear the settings page's own dropdown, so the open list is the
  // app's surface rather than the OS one; the label ellipsizes in its box.
  assert.match(archived, /<SettingsSelect[\s\S]*?className="archive-filter"[\s\S]*?All projects/)
  assert.doesNotMatch(archived, /<select\b/, 'the archived filters are still native selects')
  // A filter opens every group, for the same reason the sidebar's search does:
  // a hit inside a folded group would be invisible.
  assert.match(archived, /const open = filtering \|\| !collapsed\.has\(group\.key\)/)
  // An empty filter result offers the way back out.
  assert.match(archived, /t\('Clear filters'\)[\s\S]{0,80}?onClick=\{clearFilters\}|onClick=\{clearFilters\}[\s\S]{0,80}?t\('Clear filters'\)/)
  // The search carries the app's clear control (the UA glyph vanishes on the
  // dark surface), and Escape clears it before the settings page closes.
  assert.match(archived, /t\('Clear search'\)/)
  assert.match(archived, /event\.key !== 'Escape' \|\| !query/)
  assert.match(archived, /className="archived-session"[\s\S]*?archived-session__title[\s\S]*?archived-session__meta/)
  assert.match(archived, /className="icon-btn archived-session__delete"[\s\S]*?Delete this conversation/)
  assert.match(archived, /<ConfirmDialog[\s\S]{0,500}?Delete this conversation\?/)
  assert.match(
    archived,
    /setDeletingFiles\(\(current\) => \{[\s\S]{0,180}?next\.add\(target\.file\)[\s\S]{0,220}?void deleteSession\(target\.file\)\.finally/,
    'an archived delete must name its row before the runtime stops'
  )
  assert.match(archived, /archived-session__deleting[\s\S]{0,240}?t\('Deleting…'\)/, 'the row must say the deletion in words')
  assert.match(archived, /onClick=\{\(\) => void restoreSession\(session\.file\)\}/)

  const archivedCss = read('src/renderer/src/styles/archived-settings.css')
  const archivedHead = archivedCss.match(/\.archived-group__head \{([\s\S]*?)\n\}/)?.[1] ?? ''
  const archivedHover = archivedCss.match(/\.archived-group__head:hover \{([\s\S]*?)\n\}/)?.[1] ?? ''
  const archivedCaret = archivedCss.match(/\.archived-group__caret \{([\s\S]*?)\n\}/)?.[1] ?? ''
  assert.match(archivedHead, /background:\s*none/)
  assert.doesNotMatch(archivedHover, /background\s*:/)
  assert.doesNotMatch(archivedCaret, /margin-left\s*:/)
  assert.match(archivedCss, /\.archived-group__count \{[\s\S]*?margin-left:\s*auto/)
  // A conversation is one card with its own actions, and the search field is a
  // container the input sits inside rather than a bare text input.
  assert.match(archivedCss, /\.archived-session \{[\s\S]*?border: 1px solid var\(--border\)/)
  assert.match(archivedCss, /\.archive-search \{[\s\S]*?display: flex/)
  assert.match(archivedCss, /\.archive-filter \{[\s\S]*?height: 32px/)
  // The dropdown is the app's customizable select where Chromium has it, and
  // its control keeps one line so a long folder name cannot widen the toolbar.
  assert.match(archivedCss, /\.archive-toolbar > \.popover-wrap \{[\s\S]*?max-width: 200px/)
  assert.match(archivedCss, /\.settings-picker\.archive-filter \{[\s\S]*?height: 32px/)
  // The group heading is a row: its keyboard ring hugs the row.
  assert.match(archivedCss, /\.archived-group__head:focus-visible \{[\s\S]*?outline: 2px solid var\(--focus-ring\)/)
})

test('Wave 1 i18n keys resolve to Chinese readings without missing placeholders', () => {
  const keys = [
    'Export theme',
    'Copy theme',
    'Testing…',
    'Could not load usage statistics',
    'Could not save project',
    'Remove paired phone?',
    'Tool',
    'Loading skills…',
    'Stop the current run before changing modes',
    'Image is too large to attach',
    'Clear',
    'Rename project',
    'No matching conversations',
    '1 conversation',
    '{count} conversations',
    'Try again',
    'Copy',
    'Edit',
    'Timed out'
  ]
  for (const key of keys) {
    const zh = translate(key, 'zh-CN')
    assert.notEqual(zh, key, `${key} has no zh-CN translation`)
    assert.ok(zh.length > 0, `${key} translated to empty string`)
  }
  const revokeBody = translate(
    '“{name}” will lose access immediately and will need a new pairing code to reconnect.',
    'zh-CN'
  )
  assert.ok(revokeBody.includes('{name}'), 'revoke confirmation lost {name} placeholder')
  assert.notEqual(
    revokeBody,
    '“{name}” will lose access immediately and will need a new pairing code to reconnect.'
  )
})

test('SettingsScreen guards open popovers/selects on Escape, restores focus on close, and gates hidden chrome', () => {
  const screen = read('src/renderer/src/components/SettingsScreen.tsx')
  const app = read('src/renderer/src/App.tsx')
  const menuBar = read('src/renderer/src/components/AppMenuBar.tsx')

  assert.match(screen, /\.popover-wrap\[data-open="true"\], \.popover-wrap \[aria-expanded="true"\], \[role="dialog"\]/)
  assert.match(screen, /select:open[\s\S]{0,80}?event\.stopPropagation\(\)/)
  assert.match(screen, /window\.addEventListener\('keydown', onWindowKeyDown\)/)
  assert.match(app, /settingsReturnFocusRef/)
  assert.match(app, /toggleSidebar = useCallback\([\s\S]{0,120}?deskPage === 'settings'/)
  assert.match(app, /togglePanelFromCorner = useCallback\([\s\S]{0,120}?deskPage === 'settings'/)
  assert.match(app, /toggleTaskPanel = useCallback\([\s\S]{0,120}?deskPage === 'settings'/)
  assert.match(app, /if \(useAppStore\.getState\(\)\.deskPage === 'settings'\) setDeskPage\(null\)/)
  assert.match(app, /settingsOpen=\{deskPage === 'settings'\}/)
  assert.match(menuBar, /settingsOpen\?: boolean/)
  assert.match(menuBar, /disabled=\{settingsOpen\}/)
  assert.match(menuBar, /disabled:\s*settingsOpen/)
})

test('Settings CSS fixes card spacing, duplicate head cascade, responsive breakpoint, and migrates remaining pages onto SettingsGroup', () => {
  const css = read('src/renderer/src/styles/global.css')
  const appearanceCss = read('src/renderer/src/styles/appearance.css')
  const shared = read('src/renderer/src/components/settings/SettingsShared.tsx')

  assert.equal((css.match(/\.settings-group__head \{/g) ?? []).length, 1, 'duplicate .settings-group__head rule remains')
  assert.match(css, /\.settings-group__card \{[\s\S]{0,160}?padding:\s*var\(--sp-4\);/)
  assert.match(css, /\.settings-group__card:has\(> \.settings-fields > \.settings-item-row\)/)
  assert.match(css, /\.settings-group__card:has\(> \.settings-fields > \.settings-about-card\)\s*\{\s*padding:\s*0;\s*\}/)
  assert.doesNotMatch(css, /\.settings-layout\b/, 'stale .settings-layout responsive selector remains')
  assert.match(css, /@media \(max-width: 720px\) \{[\s\S]{0,120}?\.settings-screen \{/)
  assert.match(appearanceCss, /\.settings-about-row ~ \.settings-about-row/)
  assert.match(shared, /title\?: string/)

  for (const file of [
    'src/renderer/src/components/MemorySettings.tsx',
    'src/renderer/src/components/RemoteAccessSettings.tsx'
  ]) {
    const source = read(file)
    assert.match(source, /<SettingsGroup/, `${file} still bypasses SettingsGroup`)
    assert.doesNotMatch(source, /<section className="settings-group/, `${file} still renders raw section.settings-group`)
  }

  // The IM bots page is not a stack of setting groups: the bot list is the first
  // column and the selected bot's one card is the second, so the card is the
  // group and a SettingsGroup around it would be a card inside a card.
  const imSource = read('src/renderer/src/components/ImChannelSettings.tsx')
  assert.doesNotMatch(imSource, /<SettingsGroup/, 'the bot card wrapped itself in a settings group')
  assert.doesNotMatch(imSource, /<section className="settings-group/, 'the IM page still renders raw section.settings-group')
  assert.match(imSource, /className="im-bots"/)
  assert.match(imSource, /className="im-bot-card"/)

  // Archived conversations is a list, not a form: every conversation is its own
  // card, and a settings group around them would be a card inside a card.
  const archivedSource = read('src/renderer/src/components/ArchivedSessionsSettings.tsx')
  assert.doesNotMatch(archivedSource, /<SettingsGroup/, 'the archived list wrapped its cards in a second card')
  assert.match(archivedSource, /className="archived-session"/)
})

test('AboutSettings surfaces inline app-update controls, ArchivedSessionsSettings canonicalizes paths, ImChannel resets edit state, and RemoteAccess localizes date', () => {
  const about = read('src/renderer/src/components/settings/AboutSettings.tsx')
  assert.match(about, /subscribeAvailableAppUpdate/)
  assert.match(about, /subscribeAppUpdateInstall/)
  assert.match(about, /subscribeAppUpdateResult/)
  assert.match(about, /t\('Download update'\)/)
  assert.match(about, /t\('Restart and install'\)/)
  assert.match(about, /settings-upgrade-progress/)
  const aboutHint = 'Check for new versions in the background and download them; restart here or from the icon beside Settings'
  assert.notEqual(translate(aboutHint, 'zh-CN'), aboutHint)
  assert.match(about, /if \(savingUpdates\) return/)
  assert.match(about, /savingUpdates\s*\?\s*t\('Updating…'\)/)

  const safety = read('src/renderer/src/components/settings/SettingsShared.tsx')
  assert.match(safety, /if \(saving\) return/)
  assert.match(safety, /saving\s*\?\s*t\('Updating…'\)/)

  const archived = read('src/renderer/src/components/ArchivedSessionsSettings.tsx')
  assert.match(archived, /archiveSessionKey\(session\.file\)/)
  assert.equal(
    archiveSessionKey('C:\\Users\\Demo\\Session.JSONL'),
    archiveSessionKey('c:/Users/Demo/Session.jsonl')
  )

  const im = read('src/renderer/src/components/ImChannelSettings.tsx')
  assert.match(im, /sessionsByWorkspace/)
  assert.match(im, /createBot\('wechat'\)/)
  assert.match(im, /submitCreate/)
  assert.match(im, /setConfirmRemove\(''\)[\s\S]{0,160}?setVerifyCode\(''\)/)
  assert.match(im, /setError\(''\)/)

  const remote = read('src/renderer/src/components/RemoteAccessSettings.tsx')
  assert.match(remote, /formatDefaultDateTime\(new Date\(device\.pairedAt\), language\)/)
})

test('Wave 3 Popover, ProjectIconPicker, Font/Select pickers, and ProviderEditor keyboard & dirty guards hold', () => {
  const popover = read('src/renderer/src/components/Popover.tsx')
  assert.match(popover, /aria-selected'\) === 'true'/)
  assert.match(popover, /buttons\[next\]\.scrollIntoView\(\{ block: 'nearest' \}\)/)
  assert.match(popover, /export function handleListboxTriggerKeyDown\(/)

  const picker = read('src/renderer/src/components/ProjectIconPicker.tsx')
  assert.match(picker, /data-escape-clears=""/)
  assert.match(picker, /if \(event\.key === 'Escape' && query\)/)
  assert.match(picker, /className="project-icon-picker__colors"[\s\S]{0,500}?onKeyDown=/)

  const appearance = read('src/renderer/src/components/settings/AppearanceSettings.tsx')
  assert.match(appearance, /className="font-menu__list" role="listbox" aria-label=\{t\('Font'\)\}/)
  assert.match(appearance, /if \(event\.key === 'ArrowUp' && index <= 0\)[\s\S]{0,260}?\.font-menu__search input/)

  const shared = read('src/renderer/src/components/settings/SettingsShared.tsx')
  const general = read('src/renderer/src/components/settings/GeneralSettings.tsx')
  assert.match(shared, /handleListboxTriggerKeyDown\(event, open, toggle\)/)
  assert.match(general, /handleListboxTriggerKeyDown\(event, open, toggle\)/)

  const hook = read('src/renderer/src/hooks/useProviders.ts')
  const editor = read('src/renderer/src/components/models/ProviderEditor.tsx')
  const modelsSettings = read('src/renderer/src/components/models/ModelsSettings.tsx')
  assert.match(hook, /setLoadError\(t\(errorText\(cause\)\)\)/)
  assert.match(hook, /setError\(t\(errorText\(cause\)\)\)/)
  assert.match(hook, /\$\{t\(applyError\)\}/)
  assert.match(hook, /const dirty = Boolean\(/)
  // The editor shares the workbench with the provider list, so the unsaved-
  // changes question belongs to the page that switches rows, not to a Back
  // button inside the form.
  assert.match(modelsSettings, /if \(controller\.draft && controller\.dirty\)/)
  assert.match(modelsSettings, /Leave this editor without saving your changes\?/)
  assert.match(modelsSettings, /data-provider-edit=\{provider\.id\}/)
  assert.match(modelsSettings, /data-add-provider="true"/)
  assert.doesNotMatch(editor, /provider-editor__back/, 'the pane still draws a Back button')
})

test('ExtensionDialog approval previews, isolated timeout countdown, IME Escape guard, ContextPanel meta slice, and PermissionPicker portal cleanup hold', () => {
  // Structured approval previews for shell, edit, write, and raw fallback.
  assert.deepEqual(summarizeApprovalInput('bash', { command: 'npm test' }), {
    kind: 'command',
    command: 'npm test'
  })
  assert.deepEqual(summarizeApprovalInput('powershell', { command: 'Get-ChildItem' }), {
    kind: 'command',
    command: 'Get-ChildItem'
  })
  assert.deepEqual(summarizeApprovalInput('bash', { command: '   ' }), { kind: 'raw' })

  const multiEdit = summarizeApprovalInput('edit', {
    path: 'src/app.ts',
    edits: [
      { oldText: 'a', newText: 'b' },
      { oldText: 'c', newText: 'd' },
      { oldText: 'e', newText: 'f' },
      { oldText: 'g', newText: 'h' },
      { oldText: 'i', newText: 'j' }
    ]
  })
  assert.equal(multiEdit.kind, 'edit')
  if (multiEdit.kind === 'edit') {
    assert.equal(multiEdit.path, 'src/app.ts')
    assert.equal(multiEdit.edits.length, 4)
    assert.equal(multiEdit.totalEdits, 5)
  }

  const singleEdit = summarizeApprovalInput('edit', {
    file_path: 'src/one.ts',
    old_string: 'old',
    new_string: 'new'
  })
  assert.deepEqual(singleEdit, {
    kind: 'edit',
    path: 'src/one.ts',
    edits: [{ oldText: 'old', newText: 'new' }],
    totalEdits: 1
  })

  const writeSummary = summarizeApprovalInput('write', {
    path: 'src/out.ts',
    content: Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n')
  })
  assert.equal(writeSummary.kind, 'write')
  if (writeSummary.kind === 'write') {
    assert.equal(writeSummary.path, 'src/out.ts')
    assert.equal(writeSummary.lineCount, 30)
    assert.equal(writeSummary.truncated, true)
    assert.equal(writeSummary.preview.split('\n').length, 24)
  }

  assert.deepEqual(summarizeApprovalInput('mcp_lookup', { query: 'test' }), { kind: 'raw' })
  assert.deepEqual(summarizeApprovalInput('edit', null), { kind: 'raw' })

  const dialog = read('src/renderer/src/components/ExtensionDialog.tsx')
  assert.match(dialog, /if \(event\.isComposing \|\| event\.keyCode === 229\) return/)
  assert.match(dialog, /const TimeoutNote = memo\(function TimeoutNote/)
  assert.match(dialog, /const ApprovalPreview = memo\(function ApprovalPreview/)
  assert.match(dialog, /key=\{`\$\{choice\.value\}-\$\{index\}`\}/)
  assert.match(
    dialog,
    /useMemo\(\s*\(\) => summarizeApprovalInput\(approval\.toolName, approval\.input\),\s*\[approval\.toolName, approval\.input\]\s*\)/
  )

  const permCss = read('src/renderer/src/styles/permissions.css')
  assert.match(permCss, /\.modal__approval-cmd\b/)
  assert.match(permCss, /\.modal__approval-diff\b/)
  assert.match(permCss, /var\(--diff-del-bg\)/)
  assert.match(permCss, /var\(--diff-add-bg\)/)
  assert.doesNotMatch(permCss, /var\(--danger-soft\b|var\(--success-soft\b/)

  const contextPanel = read('src/renderer/src/components/ContextPanel.tsx')
  assert.match(contextPanel, /useSessionMetaSlice\(explicitSessionKey\)/)

  const picker = read('src/renderer/src/components/PermissionPicker.tsx')
  assert.doesNotMatch(picker, /createPortal/)
})

test('the shortcuts dialog answers on its footer, with no second close control in the head', () => {
  const dialog = read('src/renderer/src/components/ShortcutsDialog.tsx')
  assert.match(dialog, /className="modal shortcuts-dialog"/)
  // The footer's "Got it" is how this dialog is dismissed, Escape comes from the
  // dialog's own focus hook, and the backdrop is a third. The X beside the title
  // was a fourth door to the same place, drawn on a head that has nothing else
  // in it — the reader asked for it to go.
  const head = /<div className="modal__head">([\s\S]*?)<\/div>/.exec(dialog)
  assert.ok(head, 'the shortcuts head moved; update this test')
  assert.doesNotMatch(head[1], /<button/, 'the head carries no close control')
  assert.match(dialog, /useDialogFocus\(dialogRef, onClose\)/, 'Escape must still close it')
  assert.match(dialog, /<div className="modal__foot">[\s\S]*?onClick=\{onClose\}/, 'the footer still answers')
  assert.doesNotMatch(dialog, /from 'lucide-react'/, 'the X icon import left with the control')
})

test('desktop UI P1/P2 audit fixes hold across modals, settings, panels, chat, and replacers', () => {
  // P1 #10: ImChannelSettings keys ConnectionDetails, clears secrets on save, and clears createKind
  const im = read('src/renderer/src/components/ImChannelSettings.tsx')
  assert.equal((im.match(/<ConnectionDetails key=\{selected\.id\}/g) ?? []).length, 2)
  assert.match(im, /setCreateKind\(null\)[\s\S]{0,120}?setSelectedId\(channel\.id\)/)
  assert.match(im, /if \(kind === 'wecom'\) \{[\s\S]{0,120}?return\s*\}\s*setCreateKind\(null\)/)
  assert.match(im, /if \(saved\) \{\s*setAppSecret\(''\)\s*setBotSecret\(''\)\s*\}/)
  assert.match(im, /\.replace\('\{appId\}', \(\) =>/)

  // P1 #11: FileTree clears loading on root change and loads restored expanded dirs on workspaceSynced
  const fileTree = read('src/renderer/src/components/FileTree.tsx')
  assert.match(fileTree, /setLoading\(new Set\(\)\)/)
  assert.match(fileTree, /const dirs = new Set<string>\(\[root, \.\.\.expandedRef\.current\]\)/)
  assert.match(fileTree, /for \(const dir of dirs\) \{\s*void load\(dir, true\)/)

  // P1 #12 & P2 #9: the project picture strip gates on workspaceSynced, and
  // ImageCanvas listens to wheel on the stage with passive:false.
  const projectPictures = read('src/renderer/src/components/ProjectPictures.tsx')
  assert.match(projectPictures, /const workspaceSynced = useAppStore\(/)
  assert.match(projectPictures, /if \(!workspaceSynced\) return/)
  assert.match(projectPictures, /\[workspace\?\.path, workspaceSynced, scanToken\]/)
  const imageCanvas = read('src/renderer/src/components/ImageCanvas.tsx')
  assert.match(imageCanvas, /node\.addEventListener\('wheel', wheel, \{ passive: false \}\)/)
  assert.doesNotMatch(imageCanvas, /onWheel=\{/)

  // P1 #13, #20, P2 #7, #8: Composer enter-image-mode target guard, discardQueueOpen reset, clientKey locks, replacers
  const composer = read('src/renderer/src/components/Composer.tsx')
  assert.match(
    composer,
    /const onEnter = \(event: Event\) => \{[\s\S]{0,180}?if \(isMainSurface \? detail\?\.target === 'side' : detail\?\.target !== 'side'\) return/
  )
  assert.match(composer, /if \(pendingQueue\.length === 0\) setDiscardQueueOpen\(false\)/)
  assert.match(composer, /setDiscardQueueOpen\(false\)\s*\}, \[draftKey\]\)/)
  assert.match(composer, /const addingFiles = \(addingKeys\[clientKey\] \?\? 0\) > 0/)
  assert.match(composer, /if \(\(pendingAddsByKeyRef\.current\.get\(clientKeyRef\.current\) \?\? 0\) > 0\) return/)
  assert.match(composer, /const activeAtApply = targetClientKey === clientKeyRef\.current/)
  assert.match(composer, /\.replace\('\{text\}', \(\) => ghostSuggestion\)/)

  // P1 #14: Portaled modals
  for (const file of [
    'src/renderer/src/components/CommitDialog.tsx',
    'src/renderer/src/components/CommitDetailDialog.tsx',
    'src/renderer/src/components/CommitHistoryDialog.tsx',
    'src/renderer/src/components/Marketplace.tsx'
  ]) {
    const source = read(file)
    assert.match(source, /import \{ createPortal \} from 'react-dom'/, `${file} missing createPortal import`)
    assert.match(source, /createPortal\(\s*<div className="modal-layer"/, `${file} modal-layer is not portaled`)
  }

  // P1 #17: Thread compares turn.steers and passes scoped copiedUserId
  const thread = read('src/renderer/src/components/Thread.tsx')
  assert.match(thread, /sameReferences\(left\.steers, right\.steers\)/)
  assert.match(thread, /const copiedUserId =/)
  assert.match(thread, /copied=\{copiedUserId === turn\.user\.id \? turn\.user\.id : null\}/)
  assert.match(thread, /copied=\{copiedUserId === item\.id \? item\.id : null\}/)

  // P1 #19: BrowserView ignores errno === -3 and guards with navSeqRef
  const browser = read('src/renderer/src/components/BrowserView.tsx')
  assert.match(browser, /const navSeqRef = useRef\(0\)/)
  assert.match(browser, /if \(errno === -3\) return\s*if \(navSeqRef\.current !== seq\) return/)

  // P1 #20: Sidebar resets skipProjectRenameBlur on entering rename
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /skipProjectRenameBlur\.current = false\s*setProjectDraft\(project\.name\)\s*setRenamingProjectId\(projectId\)/)

  // P2 #6: Launcher localizes command.description and gates piCommands on conversationAvailable !== false
  const launcher = read('src/renderer/src/components/Launcher.tsx')
  assert.match(launcher, /conversationAvailable=\{shell\.conversationAvailable\}/)
  assert.match(launcher, /if \(tokens\.length && conversationAvailable !== false\)/)
  assert.match(launcher, /command\.description \? t\(command\.description\) : undefined/)

  // P2 #6 & #7: Error translation & safe replacer callbacks. The shelf page
  // describes an install failure before showing it, and a superseded shelf
  // read returns 'stale' instead of painting over the newer one.
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  assert.match(marketplace, /summarizeInstallFailure\(errorMessage\(cause\)\)/)
  assert.match(marketplace, /if \(seq !== requestSeq\.current\) return 'stale'/)
  assert.match(marketplace, /toast\.tone === 'error' \? t\(toast\.note\) : toast\.note/)
  assert.match(marketplace, /t\('Install \{name\}\?'\)\.replace\('\{name\}', \(\) => pendingInstall\.name\)/)

  const resource = read('src/renderer/src/components/ResourceManager.tsx')
  assert.equal((resource.match(/className="marketplace-manage__row-error">\{t\(rowErrors\[key\]\)\}/g) ?? []).length, 2)
  assert.match(resource, /t\('Installing \{name\}…'\)\.replace\('\{name\}', \(\) => installingLabel\)/)
  assert.match(resource, /t\('Install \{name\}\?'\)\.replace\('\{name\}', \(\) => pendingInstall\.value\)/)
  assert.match(resource, /t\('Remove \{name\}\?'\)\.replace\(\s*'\{name\}',\s*\(\) =>/)

  const canvasSend = read('src/renderer/src/components/CanvasSend.tsx')
  assert.match(canvasSend, /reason instanceof Error \? t\(reason\.message\)/)
  assert.match(canvasSend, /: t\(error\)/)

  const review = read('src/renderer/src/components/ReviewView.tsx')
  assert.match(review, /\.replace\('\{file\}', \(\) => mentionPath\.replace\(\/\\\\\/g, '\/'\)\)/)

  const branchMenu = read('src/renderer/src/components/BranchMenu.tsx')
  assert.match(branchMenu, /t\('Branch: \{name\}'\)\.replace\('\{name\}', \(\) =>/)

  const runStatus = read('src/renderer/src/components/RunStatusRow.tsx')
  assert.match(runStatus, /\.replace\('\{session\}', \(\) => holderTitle\)/)
  assert.match(runStatus, /\.replace\('\{folder\}', \(\) => folder\)/)

  const fileViewer = read('src/renderer/src/components/FileViewer.tsx')
  assert.match(fileViewer, /t\('Take a look at \{file\} and tell me'\)\.replace\('\{file\}', \(\) => target\)/)

  // P2 #9: Polish fixes across ScheduledTasksDialog, TopBar, MessageItem, CommitDetailDialog, HooksSettings, AppearanceSettings, RemoteAccessSettings, PluginsSettings
  const scheduled = read('src/renderer/src/components/ScheduledTasksDialog.tsx')
  assert.match(scheduled, /const discardDraft = \(\) => \{\s*setBlockedSwitch\(null\)/)
  assert.match(scheduled, /\[tasks, statusFilter, search, workspaces, now, t\]/)

  const topBar = read('src/renderer/src/components/TopBar.tsx')
  assert.match(topBar, /const closeModelList = useCallback\(/)
  assert.equal((topBar.match(/event\.nativeEvent\.keyCode === 229/g) ?? []).length, 2)

  const messageItem = read('src/renderer/src/components/MessageItem.tsx')
  assert.match(messageItem, /if \(!editing\) \{\s*setSending\(false\)\s*setDraft\(item\.text\)/)
  assert.match(messageItem, /if \(input\.value !== item\.text\)/)

  const commitDetail = read('src/renderer/src/components/CommitDetailDialog.tsx')
  assert.match(commitDetail, /requestAnimationFrame\(\(\) => filterInputRef\.current\?\.focus\(\)\)/)

  const hooks = read('src/renderer/src/components/settings/HooksSettings.tsx')
  assert.match(hooks, /setDraft\(\(current\) => \(current\?\.id === target\.id \? null : current\)\)/)

  const appearance = read('src/renderer/src/components/settings/AppearanceSettings.tsx')
  assert.match(appearance, /window\.setTimeout\(\(\) => URL\.revokeObjectURL\(url\), 1000\)/)
  assert.doesNotMatch(appearance, /a\.click\(\)\s*URL\.revokeObjectURL\(url\)/)

  const remote = read('src/renderer/src/components/RemoteAccessSettings.tsx')
  assert.match(remote, /const statusGenRef = useRef\(0\)/)
  assert.match(remote, /if \(inFlightMutationsRef\.current > 0 \|\| statusGenRef\.current !== gen\) return/)

  const plugins = read('src/renderer/src/components/settings/PluginsSettings.tsx')
  assert.match(plugins, /const browserGenRef = useRef\(0\)/)
  assert.match(plugins, /if \(browserMutatingRef\.current > 0 \|\| browserGenRef\.current !== gen\) return/)
  assert.match(plugins, /browserStatus\.error \? t\(browserStatus\.error\) : t\('Not connected'\)/)

  // Round 2 P2 #10: ExtensionDialog keeps selectedSessionKey across draft promotion via sameConversation,
  // and ToolResultPanel gates shellCommandLines on shown (open || exiting) to avoid closing-fade Shiki flash.
  const extensionDialog = read('src/renderer/src/components/ExtensionDialog.tsx')
  assert.match(
    extensionDialog,
    /if \(selectedSessionKey && !pendingSessions\.some\(\(entry\) => sameConversation\(entry\.sessionKey, selectedSessionKey\)\)\)/
  )
  const toolResultPanel = read('src/renderer/src/components/conversation/ToolResultPanel.tsx')
  assert.match(
    toolResultPanel,
    /const shellCommandLines = useMemo\(\s*\(\) => \(shown && shellCommand \? countLines\(shellCommand\) : 0\),\s*\[shown, shellCommand\]\s*\)/
  )
})
