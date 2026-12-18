// Loaded before every test file (bunfig.toml). On a Mac with WhatsApp
// installed, a node started without bridge options would switch the local
// WhatsApp bridge on and import the developer's real chats into a test home.
// Point it at a folder that doesn't exist; tests that want WhatsApp pass a
// fixture (`dataDir`).
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.YAP_WA_DIR ||= join(tmpdir(), 'yap-test-no-whatsapp')
// The same for Apple Mail: tests that want email pass a fixture (`dataDir`).
process.env.YAP_MAIL_DIR ||= join(tmpdir(), 'yap-test-no-mail')
delete process.env.YAP_EMAIL
// Nor do they ever find or start the developer's real yapping.app (mac.ts):
// tests that want an app pass their own.
process.env.YAP_MAC_APP ||= 'none'

// Slack: nothing in the suite may reach the real Slack. Tests that want it
// pass a fake server (`api`); everything else is pointed at a closed port.
process.env.YAP_SLACK_API ||= 'http://127.0.0.1:9/api/'

// The Slack desktop app: tests use fixtures (`desktopDir`), never the real one.
process.env.YAP_SLACK_DESKTOP_DIR ||= join(tmpdir(), "yap-test-no-slack-desktop")

// Teams: never Microsoft. A bridge that somehow signed in would reach nothing.
process.env.YAP_TEAMS_LOGIN ||= 'http://127.0.0.1:9'
process.env.YAP_TEAMS_GRAPH ||= 'http://127.0.0.1:9/v1.0'
// …and never the Teams app's own cache: no Teams app, and its folder points nowhere.
process.env.YAP_TEAMS_APP ??= ''
process.env.YAP_TEAMS_DIR ||= join(tmpdir(), 'yap-test-no-teams')

// Gmail: never Google. No OAuth client (so nothing can start a real sign-in),
// and every endpoint at a closed port. Tests that want Gmail pass a fake.
process.env.YAP_GMAIL_BASE ||= 'http://127.0.0.1:9'
delete process.env.YAP_GMAIL_CLIENT_ID
delete process.env.YAP_GMAIL_CLIENT_SECRET

// Nothing on the developer's screen and nothing of theirs touched, whatever
// their shell says: no browser opens, no app is started or driven, the
// one-reader rule is not switched off, and the default home is a throwaway
// one (never ~/.yapping). Tests that want any of these set them themselves.
process.env.YAP_NO_BROWSER = '1'
// A test that names an app (YAP_MAC_APP) and reaches the point of starting it
// runs this no-op instead of `open` or launchctl; tests with a stand-in set their own.
process.env.YAP_MAC_APP_START = ':'
delete process.env.YAP_READ_OTHER_APPS
delete process.env.YAP_WA_SEND
delete process.env.YAP_WA_MODE
delete process.env.YAP_TEAMS_MODE
process.env.YAP_WA_AX_BIN = join(tmpdir(), 'yap-test-no-wa-ax')
process.env.YAP_HOME = mkdtempSync(join(tmpdir(), 'yap-test-home-'))
