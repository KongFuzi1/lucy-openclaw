# Lucy Gmail

Lucy's eyes on Mika's inbox. Read-only Gmail (IMAP App Password). No outbound mail, ever.

## Tools

- `search_mail` — skim INBOX, envelope-tagged.
- `read_mail` — open one message by uid.
- `handle_mail` — tag with `Lucy/<Category>` + mark read.

Every result starts with `[FROM:X] [UNREAD/READ] [CATEGORY?]` — same tag dialect as `lucy-scheduler`. Lucy routes from there into reminders or calendar; this plugin is just the pipe in.

## Config

```jsonc
{
  "username": "mika@example.com",
  "appPassword": "xxxx xxxx xxxx xxxx",
  "principal": "mika@example.com",
  "senders": {
    "HR":    { "address": "hr@company.com" },
    "BANK":  { "address": "noreply@bank.example" }
  }
}
```

Generate an App Password at https://myaccount.google.com/apppasswords (2FA required). Address matches against the envelope `From`; principal renders as `[FROM:USER]`, anything else falls through to `[FROM:UNKNOWN]`.

## Build

```bash
npm install
npm run build
```
