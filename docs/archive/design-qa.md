> [!NOTE]
> **Archived Legacy Document (`baseline-node-freeze`)**: These QA notes belong to the earlier Node.js UI prototype. See [README.md](../../README.md) and [docs/screenshots/](../screenshots/) for the active Go + React 19 Workbench UI.

source visual truth path:
- C:\Users\admin\.codex\generated_images\019e58e3-c9ee-7203-8f6f-19bff6a3f0c2\ig_0820e5ae04386e72016a375e79f8608191aa301dca7756013a.png
- C:\Users\admin\.codex\generated_images\019e58e3-c9ee-7203-8f6f-19bff6a3f0c2\ig_0820e5ae04386e72016a375ecd9a9881918be4c76af146ffb6.png
- C:\Users\admin\.codex\generated_images\019e58e3-c9ee-7203-8f6f-19bff6a3f0c2\ig_0820e5ae04386e72016a375f38da1c81918b14794e9b6d967a.png

implementation screenshot path:
- E:\evework\dataapi-studio-prototype\screenshot-catalog.png
- E:\evework\dataapi-studio-prototype\screenshot-home.png
- E:\evework\dataapi-studio-prototype\screenshot-author.png
- E:\evework\dataapi-studio-prototype\screenshot-debug.png
- E:\evework\dataapi-studio-prototype\screenshot-review.png
- E:\evework\dataapi-studio-prototype\screenshot-consumer.png
- E:\evework\dataapi-studio-prototype\screenshot-inbox.png
- E:\evework\dataapi-studio-prototype\screenshot-runs.png
- E:\evework\dataapi-studio-prototype\screenshot-rollback.png
- E:\evework\dataapi-studio-prototype\screenshot-packages.png
- E:\evework\dataapi-studio-prototype\screenshot-permissions.png
- E:\evework\dataapi-studio-prototype\screenshot-policies.png
- E:\evework\dataapi-studio-prototype\screenshot-audit.png
- E:\evework\dataapi-studio-prototype\screenshot-errors.png

viewport: 1440 x 1024
state: catalog, authoring, debug after Run Test, publish review
additional state: workspace home, consumer API details, review inbox, run history, rollback release
governance state: package registry, field permissions, CRUD risk policy, batch write audit, unified error codes

full-view comparison evidence:
- The implementation follows the selected Professional Data Workbench direction: persistent left navigation, API group panel, SQL authoring workspace, right-side inspectors, debug request/response layout, and publish review workflow.
- The rendered screenshots were captured from the local app after interaction tests.

focused region comparison evidence:
- SQL authoring: editor, parameter builder, response fields, guardrails, and preview result are present and readable.
- Debug: request builder, JSON response viewer, execution detail steps, performance summary, and log area are present and interactive.
- Publish review: SQL diff, automated checks, release controls, consumer impact, and publish timeline are present and readable.
- Long-term usability additions: task-first home, consumer-facing API detail, review inbox, run history, and rollback flow are present and readable.
- Governance additions: Python package registry, field permission matrix, CRUD approval policy, batch summary audit, and unified error catalog are present and readable.

findings:
- No actionable P0/P1/P2 findings remain.

patches made since previous QA pass:
- Fixed top-level New SQL API button so it opens the authoring screen.
- Reduced grid widths to remove horizontal overflow at 1440px.
- Changed authoring preview summary to stack under the result table to avoid clipping.
- Tightened brand and execution-detail typography to avoid text collisions.
- Added long-term platform pages: home, consumer detail, review inbox, run history, rollback.
- Added governance pages: Python packages, field permissions, CRUD policy, batch audit, error codes.
- Added Approvals -> Inbox behavior and Run History -> Rollback navigation.
- Added Home Governance Setup navigation to the five governance pages.
- Removed generic API status badges from non-API page titles.
- Wrapped long code samples to avoid clipping.

verification:
- HTTP check returned 200 for http://127.0.0.1:4173/.
- JavaScript syntax check passed with `node --check app.js`.
- Playwright interaction test passed with no page errors.
- Run Test updated debug total to 74 ms.
- Schedule modal opened successfully.
- Document scroll width equals viewport width at 1440px.
- Added flow test passed: Home -> APIs -> Consumer View -> Approvals Inbox -> Publish Review -> API Details -> Run History -> Rollback.
- Added governance flow test passed: Home -> Python Packages -> Field Permissions -> CRUD Risk Policy -> Batch Write Audit -> Unified Error Codes.
- Visual QA passed for all five governance screenshots at 1440 x 1024.

final result: passed
