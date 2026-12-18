// The Slack app a person creates in their own workspace so Waffles can read
// their Slack on their Mac. It is theirs: created in their workspace, installed
// by them, never distributed. Slack treats an app like that as internal,
// which keeps its normal rate limits (Slack's 2025 limit of one history call a
// minute applies to apps distributed outside the Marketplace, not to these).
//
// Read-only by construction: user scopes that read, and nothing that writes.
// No bot user. Events arrive over Socket Mode (no public URL needed) once the
// person also makes an app-level token; without one, Waffles polls politely.
// Token rotation stays off, so the user token doesn't expire every 12 hours.

export const SLACK_USER_SCOPES = [
  'channels:history', 'groups:history', 'im:history', 'mpim:history', // read messages where they are a member
  'channels:read', 'groups:read', 'im:read', 'mpim:read', // which conversations, and where they last read
  'users:read', // people's names
] as const

export const SLACK_USER_EVENTS = ['message.channels', 'message.groups', 'message.im', 'message.mpim'] as const

export function slackManifest(name = 'Waffles (read-only)') {
  return {
    _metadata: { major_version: 2, minor_version: 1 },
    display_information: {
      name,
      description: 'Lets Waffles on your own computer read your Slack, so your AI has the context. Read-only.',
      long_description:
        'This app belongs to you. It lets the Waffles app on your own computer read the Slack conversations you are already in (direct messages, group DMs and channels), so your AI has context when you ask it for help. It cannot post, react, or mark anything read. Messages go from Slack to your computer only; they do not pass through Waffles\'s servers. Remove the app any time from your workspace\'s app settings.',
      background_color: '#1f1d1a',
    },
    oauth_config: { scopes: { user: [...SLACK_USER_SCOPES] } },
    settings: {
      event_subscriptions: { user_events: [...SLACK_USER_EVENTS] },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  }
}

// Opens Slack's "create an app" page with this manifest filled in.
export function slackCreateAppUrl(name?: string): string {
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(slackManifest(name)))}`
}

// What the person does, in order. Shown by the sidebar and `waffles slack link`.
export const SLACK_STEPS = [
  'Open the link and pick the workspace, then click Next and Create. (It makes a small app that only you use. It can only read.)',
  'Click "Install to Workspace", then "Allow". If your workspace asks admins to approve apps, it says "Request to Install" instead: request it and come back once it\'s approved.',
  'Open "OAuth & Permissions" and copy the "User OAuth Token" (it starts with xoxp-). Paste it into Waffles.',
  'For messages the moment they arrive (optional): open "Basic Information" › "App-Level Tokens" › "Generate Token and Scopes", add the scope connections:write, generate, and paste that token too (it starts with xapp-). Without it, Waffles checks for new messages every so often.',
]
