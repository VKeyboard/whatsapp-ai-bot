# Omni browser service

The bot's own Chrome environment: a headless Chrome behind a small token-protected HTTP API, so the assistant can open pages, read them, click and type for the user.

Endpoints (all need `x-api-key: $BROWSER_TOKEN`, except `/health`):
- `POST /goto {"url","wait"}` open a page and return its text
- `GET /read` text of the current page
- `POST /click {"selector"|"text","wait"}` click and return the new text
- `POST /type {"selector","text","enter"}` fill a field
- `GET /shot` screenshot as base64 PNG
- `POST /js {"script"}` run an expression in the page
- `POST /reset` close and relaunch the browser

Deploy free on Hugging Face Spaces (Docker, port 7860) or Render (Docker). Set `BROWSER_TOKEN` to a secret.
