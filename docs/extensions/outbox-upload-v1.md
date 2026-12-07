# Outbox upload, v1

URI: `https://github.com/fulgas/claude-a2a/blob/main/docs/extensions/outbox-upload-v1.md`

An A2A extension of claude-a2a's. A caller asks the agent to upload named files of a task's answer to URLs the caller presigned, such as S3 PUT URLs, instead of sending them back as bytes. The agent answers each one with a `url` part that names the object.

## Declaration

The agent card declares it when the server lists hosts in `fetchUrlHosts` (`--fetch-url-hosts`):

```json
{ "uri": "https://github.com/fulgas/claude-a2a/blob/main/docs/extensions/outbox-upload-v1.md", "required": false,
  "description": "Uploads named outbox files to PUT URLs on listed hosts" }
```

## Request

A message activates it by naming the URI, in its `extensions` or in the `A2A-Extensions` header, and by carrying, in its `metadata` under the URI, a map from outbox file name to where that file goes:

```json
{
  "message": {
    "role": "ROLE_USER",
    "parts": [{ "text": "Cut the trailer." }],
    "extensions": ["https://github.com/fulgas/claude-a2a/blob/main/docs/extensions/outbox-upload-v1.md"],
    "metadata": {
      "https://github.com/fulgas/claude-a2a/blob/main/docs/extensions/outbox-upload-v1.md": {
        "trailer.mp4": { "url": "https://s3.internal:9000/studio/ep-12/trailer.mp4?X-Amz-Signature=…", "media_type": "video/mp4" }
      }
    }
  }
}
```

- The key is a file name the task leaves in its outbox: a letter or digit first, then letters, digits, `.`, `_` or `-`, up to 255 characters.
- `url` is required: an `http` or `https` URL on a host `fetchUrlHosts` lists, which takes a `PUT` of the file, with no user or password in it. A host listed without a port matches port 80 for `http` and 443 for `https`.
- `media_type` is optional: the `Content-Type` of the `PUT`, and the part's media type. Without it, the type comes from the file's extension, as for any outbox file, or `application/octet-stream`.

A map in a message that does not name the extension is ignored: the files go back as bytes, as without it. A map that is not an object, a name that is not a file name, a URL on a host not listed or not over `http` or `https`, or a media type that is not one fails the task before Claude runs it.

## Upload

When the task completes, each outbox file the map names is sent with one `PUT`: streamed from disk, with `Content-Type` and `Content-Length`, following no redirect, within 10 minutes. Any status but 2xx fails the task, and stops the upload at once. A name the outbox does not hold fails the task: the caller asked for that file. A cancel stops an upload under way, and the task ends CANCELED. A file the map names does not count against `outboxMaxFileMiB` or `outboxMaxTotalMiB`, only against `outboxMaxFiles`. Files the map does not name are sent as before, as bytes or data.

## Reply

The file's artifact, named after the file without its extension as any outbox artifact is, holds one `url` part:

```json
{
  "name": "trailer",
  "parts": [
    {
      "url": "https://s3.internal:9000/studio/ep-12/trailer.mp4",
      "filename": "trailer.mp4",
      "mediaType": "video/mp4",
      "metadata": {
        "https://github.com/fulgas/claude-a2a/blob/main/docs/extensions/outbox-upload-v1.md": {
          "sha256": "0cab1c96…",
          "size": 5
        }
      }
    }
  ]
}
```

- `url` is the `PUT` URL without its query: the object's address, which the caller reads with its own credentials.
- `sha256` is the hex SHA-256 of the bytes sent, and `size` their count.

## Failure

A failed upload fails the task with a status message such as `the task's outbox could not be uploaded: trailer.mp4: the upload to s3.internal:9000 failed: HTTP 403`. It names the file and the host, never the URL: a presigned URL's query is a secret. The server logs each upload to stderr, as JSON: the file, size, sha256 and duration, no URL.
