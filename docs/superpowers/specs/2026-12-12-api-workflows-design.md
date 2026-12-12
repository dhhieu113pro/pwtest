# API workflows and OpenAPI drafts

API cases can save dotted JSON response fields and use them in later paths, headers, and JSON bodies. The variables live for one case. A request can check a JSON Schema alongside the existing status and field assertions. Reports retain failed request details, schema error locations, and missing variable names.

`pwtest import-openapi` reads a local OpenAPI document and produces an editable project draft. It includes operations with a concrete success response and enough documented input values to construct a request. It reports skipped operations and keeps the active project unchanged until apply.
