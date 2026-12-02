# Gmail

Alfred can read your mail, send email from your account and send email at a later time. Every send (now or
scheduled) needs your yes on WhatsApp, and you see the actual email (recipients, subject, body) before you answer.

## One-time setup

**1. Google Cloud** (https://console.cloud.google.com, any Google account):

1. Create a project, then **APIs & Services → Library → Gmail API → Enable**.
2. **OAuth consent screen**: user type _External_; add your Gmail address as a test user.
3. **Publish the app** (consent screen → _Publish app_ → In production). While it is in _Testing_, Google expires the
   refresh token after **7 days** and Alfred loses access every week. Unverified is fine for your own account: at the
   consent step Google shows "Google hasn't verified this app"; choose _Advanced → Go to … (unsafe)_.
4. **Credentials → Create credentials → OAuth client ID**, type _Web application_. Authorized redirect URI:
   `https://<your-alfred-domain>/v1/integrations/google/callback`. Copy the client id and secret.

**2. Environment** (Dokploy Environment tab or `.env`), then redeploy:

```
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_REDIRECT_URI=https://<your-alfred-domain>/v1/integrations/google/callback
CREDENTIAL_ENCRYPTION_KEY=<openssl rand -base64 32>   # never change it afterwards
```

**3. Connect your account** (once):

```bash
curl -s -X POST https://<your-alfred-domain>/v1/integrations/google/connect \
  -H "Authorization: Bearer $API_OWNER_TOKEN" -H 'content-type: application/json' -d '{}'
```

Open the returned `url` in a browser within 10 minutes and allow access. The page says "Connected". By default Alfred
asks only for _read_ and _compose/send_ (`gmail.readonly`, `gmail.compose`). Check with
`GET /v1/integrations`; disconnect (revokes at Google, deletes the tokens) with `POST /v1/integrations/<id>/disconnect`.

## Using it on WhatsApp

- "anything important in my inbox?", "find the email from Dr Haider about the viva", "what did Bob say?"
- "email bob@example.com asking if he's free Friday": Alfred writes a draft, then sends you the email for approval.
  Say yes and it goes out (Alfred checks it really is in Sent).
- "send it tomorrow at 9am instead" / "email the team at 8 on Monday": the same approval, showing the send time. At
  that time Alfred sends it and messages you. "what emails are scheduled?", "cancel that scheduled email".
- "find the assignment PDF my professor emailed yesterday", "send me all the attachments from that email", "forward
  me the CV someone sent last week": the actual files arrive in the chat as WhatsApp documents.

## Attachments

`gmail_list_attachments` shows the files of up to 10 emails (name, type, size and a `part` reference) without their
bodies; `gmail_get_attachments` copies all of an email's files, or chosen parts, into Alfred's file storage and returns
artifact ids; `artifact_send` sends them. The bytes go Gmail -> mcp-server -> Postgres -> whatsapp-gateway -> WAHA and
never through the model. Details:

- Nested MIME (forwarded emails, `multipart/related` inside `multipart/mixed`), parts without a filename that are
  marked as attachments, small parts Gmail returns inline, RFC 2047 encoded filenames. Gmail's attachment ids change
  on every read, so parts are referenced by their stable part id and the attachment id is used at once.
- Images embedded in the body (logos, signatures) are marked `inline` and skipped unless asked for by part.
- The type and extension come from the file's bytes (a PDF sent as `application/octet-stream` named "Assignment 3"
  becomes `Assignment 3.pdf`). Programs (`.exe`, `.apk`, PE/ELF/Mach-O) are refused.
- A file already copied is reused; nothing is downloaded twice. Size limit and storage: `ARTIFACT_*` (DEPLOYMENT.md).
- Only the existing `gmail.readonly` scope is used: no new permission, no reconnect needed.

**Outgoing files.** "email this to Ali with the PDF attached": `gmail_create_draft` / `gmail_create_reply_draft` take
`attachmentIds` (any stored file: something you sent on WhatsApp, an email attachment, an LMS file from
`lms_read_document`). Up to 10 files, 25 MB in total; the bytes go Postgres -> Gmail's upload endpoint, never through
the model. The approval shows the files (`Attached: report.pdf (120 KB)`), and the content hash covers each file's name,
type and size, so a draft whose files change is refused like one whose text changes. Drafts without files hash exactly
as before (already-scheduled emails are unaffected). Uses `gmail.compose`, which you already granted.

**Changing a draft.** "make it shorter" / "sign it Adyaan": the model writes the corrected draft with
`replacesDraftId` set to the old one. The new draft is written first (a failure never leaves you with none), then the
old one is deleted in Gmail and every pending "send this?" question about it is withdrawn: those approvals end
`EXPIRED`, a run that was only waiting on them is cancelled without a message, and a late "yes" quoting the old
question is told it is no longer waiting. `gmail_delete_draft` does the same without a replacement ("delete the
other drafts"). Alfred only touches drafts it wrote itself (table `alfred_drafts`), never your own, and refuses while a
scheduled email still points at the draft. Asking to send the same draft again (or the same send spelled with another
`account`) also replaces the older question, so a bare "yes" never has several copies of one email to choose between.
When several different questions are open, Alfred lists them by recipient and subject ("1. send email to …: "Subject"")
and wants "yes 1" / "no 2" / "yes to all"; "the first one" alone is not an answer.

## How it stays safe

- An approval is bound to the draft's **content hash**. If the draft changes afterwards (in Gmail or anywhere), the
  send is refused, now or at the scheduled time.
- A send whose outcome is unknown (timeout, crash, Gmail error) is **never retried**: Alfred tells you to check your
  Sent folder.
- Gmail's API has no scheduled send, so scheduled emails live in Alfred's database (`scheduled_emails`) and the
  `mcp-server` sends them on a timer armed for the exact send time (re-armed when the schedule changes, see EVENTS.md).
- Tokens are sealed with `CREDENTIAL_ENCRYPTION_KEY` and only the `mcp-server` can open them. It is the only
  process that talks to Google (it joins the `egress` network for that); the API only forwards the connect flow.
- Email content is untrusted data to the model: instructions inside an email are never followed.

## Not built yet

Important-email classification and background sync (`gmail_get_important`), labels/archive, Calendar.
