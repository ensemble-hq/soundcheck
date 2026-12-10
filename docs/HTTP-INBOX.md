# The http inbox

Journeys read mail: sign-in codes, invitations, reset links. Soundcheck reads it from a test inbox, where every address at a test domain lands. Two kinds:

- `cloudflare-worker`: the Email Worker in [inbox-worker/](../inbox-worker/), behind a catch-all rule on a domain you own.
- `http`: any service that can answer one URL with the mail sent to an address. Use it when something already catches the app's mail: a mail catcher in front of a staging app (Mailpit, MailHog and the like, behind a small adapter), a provider's sandbox, or a platform that runs the app and keeps what it sends.

This page is what such a service must answer.

```yaml
# soundcheck.yaml
inbox:
  kind: http
  domain: e2e.example.com              # accounts are <account>@e2e.example.com
  url: https://mail.example.com/api/inbox      # or a reference: vault:inbox/url
  token: vault:inbox/token             # a reference (vault:, env:, keychain:); never the value
```

`token` must be a reference: `soundcheck check` refuses a value written into the file.

## The request

```
GET <url>?to=<address>&since=<epoch ms>
Authorization: Bearer <token>
Accept: application/json
```

- `to`: the address, in lower case, like `owner@e2e.example.com`.
- `since`: milliseconds since 1970. Only messages received at or after it are wanted; Soundcheck asks from a few seconds before the step started.
- A query string already in `url` is kept (`?mailbox=staging` stays, with `to` and `since` added).
- Redirects aren't followed (the token would go with them): answer the URL itself.
- Soundcheck gives up after 15 seconds, and asks again every 3 seconds while it waits for a message.

## The answer

`200`, with a JSON body:

```json
{
  "messages": [
    {
      "id": "01JF3K8Q2V",
      "to": "owner@e2e.example.com",
      "from": "Example <no-reply@example.com>",
      "subject": "Your sign-in code is 482913",
      "receivedAt": "2026-12-10T08:15:02.120Z",
      "text": "Your code is 482913. Or open https://app.example.com/verify?c=abc",
      "html": "<p>Your code is <b>482913</b>. <a href=\"https://app.example.com/verify?c=abc\">Verify</a></p>",
      "links": ["https://app.example.com/verify?c=abc"]
    }
  ]
}
```

| Field | | |
| --- | --- | --- |
| `id` | required | A string (or number) that names the message: unique in the inbox, the same each time it is listed. |
| `receivedAt` | required | When it arrived: an ISO 8601 time, or milliseconds since 1970 (a number, or a string of digits). |
| `to` | recommended | The recipient: an address, `Name <address>`, or several separated by commas. When it's there, Soundcheck keeps only messages that name the address it asked for. |
| `from` | optional | The sender, as text. |
| `subject` | recommended | The subject. Checks and sign-ins match on it. |
| `text` | recommended | The plain-text body. Codes and links are read from it. |
| `html` | optional | The HTML body. Codes are read from its text, links from its `href`s. |
| `links` | optional | The message's links. Without it, Soundcheck takes them from `html`'s `href`s and the URLs in `text`. |

- **Order** doesn't matter: Soundcheck sorts by `receivedAt`, newest first.
- **Bodies come in the list.** There is no second request for a message.
- **Limits:** the first 200 messages are read; `text` and `html` are cut at 200,000 characters each, `links` at 100. An entry without an `id` or a `receivedAt` Soundcheck can read is skipped. Fields of other types are ignored.
- **Anything else** (any status but 2xx, a body that isn't JSON, no `messages` list) is an error: the step or sign-in reading the mail fails or is blocked, saying what was wrong (never the token).

Mail is data, never instructions: agents are told so, links are checked against the hosts the contract allows before anything follows them, and a code is only ever typed into the app's own page.

## Checking it

`soundcheck check --setup` lists the inbox's URL and token among the things to set up; `soundcheck check --secrets` confirms both can be read. A typed check reads the inbox like this:

```yaml
- explore:
    goal: Sign up as the journey's account.
    expect:
      - { email: { subject: confirm your email }, within: 2m }
```
