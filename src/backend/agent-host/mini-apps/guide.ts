// The guide topic `apps`: how an agent writes an app. Kettu's agents read it in English.

import { PRODUCT_NAME } from '@shared/product'

export const appsGuide = (): string => `# ${PRODUCT_NAME}'s apps

An app is a small piece of software the user keeps and opens inside ${PRODUCT_NAME}: a tracker, a form, a board, a tool for one job. Make one when the user asks for something of their own to keep using. For a page to look at once, make an artifact instead.

## Steps

1. \`list_apps\` first: when an app for the job exists, change it rather than making a second.
2. \`create_app\` with a name and a template, \`page\` unless the app needs packages or many components. It answers with the folder. \`app_status\` before you change an existing app also keeps a copy of its source the user can go back to.
3. Write the files in that folder with your own tools. Keep everything the app needs inside it; nothing in \`node_modules\`, \`dist\` or \`.git\` counts as source.
4. \`app_status\` again: \`problem\` says what is wrong in app.json, \`output\` is what its commands wrote, \`pageErrors\` what its pages reported while the user had it open. You cannot allow a permission or install packages; tell the user what to allow and why.

## app.json

\`\`\`json
{
  "name": "Reading list",
  "description": "Books to read and notes on them.",
  "entry": "index.html",
  "width": 900,
  "height": 700,
  "permissions": ["files.read"],
  "controls": []
}
\`\`\`

- \`permissions\`: only what the app uses, of \`files.read\`, \`files.write\`, \`run\`, \`network\`, \`sample\`. The user allows each one.
- \`dev\`, for a project with a server of its own: \`command\` is a list of words, not a shell line, where \`{port}\` and \`{base}\` are filled in; it must listen on 127.0.0.1. \`install\` fetches its packages when the user says so. \`backend\` is \`{"command": [...], "health": "/health"}\`; the page reaches it at \`/api/\`, and it finds its port in \`{port}\` or \`PORT\`. These commands run with the user's own rights. Changing them, or asking for \`run\` in permissions later, asks the user again.
- \`controls\`: parts of the app other agents may read and change while it is closed, at \`/apps/<id>/<path>\`. Each has \`path\`, \`description\`, \`kind\` (\`value\` or \`action\`), \`writable\`, a JSON Schema in \`schema\`, and \`source\`: \`{"type": "data", "document": "books"}\` or \`{"type": "backend", "path": "/api/books"}\`. A backend value is read with GET and written with PUT, an action runs with POST, all in JSON.

## What a page may call

A page has no access to ${PRODUCT_NAME}, to the network or to files by itself. \`await kettu.use(name)\` gives an object of functions, or null when the manifest does not ask for it, the user did not allow it, or the page runs elsewhere. Check for null and say in the page what is missing.

- \`data\`, always there: JSON documents kept apart from the source. Use it, not localStorage. \`data.get('books')\` gives the value or null, \`data.set('books', value)\` writes it, \`data.delete(name)\`, \`data.list()\`, and \`const stop = data.watch(({name, revision}) => ...)\` hears every change, also an agent's. Names are lowercase letters, digits, \`.\`, \`_\`, \`-\`. A \`set\` rejects with code \`conflict\` when another window wrote the document since this page read it: read it again and apply the change to that. At most 1 MiB a document.
- \`files\` (\`files.read\`): \`files.list(path, {folder})\`, \`files.read(path, {folder, as: 'bytes'})\`, \`files.folders()\`. Without \`folder\` it is the app's own; the user adds others.
- \`files_write\` (\`files.write\`): \`write(path, textOrBytes, {folder})\`. Keep what a page or a program of the app writes in \`files/\`, as a change elsewhere in the folder loads the page again.
- \`run\`: \`const {code, stdout, stderr, stopped} = await run.exec(['git', 'status'], {cwd, folder, input, timeoutMs, onOutput, signal})\`. A list of words, never a shell line; 60 s unless timeoutMs says more, at most 10 minutes; 1 MiB of output.
- \`network\`: \`await network.fetch(url, {method, headers, body, as: 'bytes'})\` gives \`{status, ok, url, headers, text}\`, or \`bytes\`. Only https addresses on the internet.
- \`sample\`: \`await sample.ask(question, {format: 'json', onText})\` asks the user's agent, which has no tools there.

A refused call rejects with \`{code, message}\`. Never put a password, key or token in an app's files or data.

## Good apps

Show something useful at once, with an empty state that says what to do. Save as the user works. Follow light and dark with \`color-scheme\` and \`prefers-color-scheme\`, and fit a narrow window. Bring every script, style and font as a file of the app: pages load nothing from other sites.`
