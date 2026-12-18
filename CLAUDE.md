# Notes for agents

## Spelling

Write American English everywhere: docs, comments, docstrings, identifiers,
test names, UI text and commit messages. For example: enroll, enrolls,
enrollment (enrolled and enrolling are the same in both); color; behavior;
neighbor; honor; center; gray; canceled; labeled; license (the noun too);
catalog; judgment; math; analyze; and -ize, not -ise (recognize, authorize,
normalize, organization).

Leave a name that belongs to someone else as it is spelled: `aria-labelledby`
(HTML), Python's `asyncio.CancelledError`, FastAPI's `dependant`, tldraw's
`"grey"` color, dockview's `--dv-tab-group-color-grey` and
`createDismissableLayer`, Monaco's `vscodeApiInitialised`, and Shiki's
`andromeeda` theme. Don't edit `frontend/src/lib/client/`: it is generated
from the backend's OpenAPI (`npm run api`), so fix the backend and regenerate.
