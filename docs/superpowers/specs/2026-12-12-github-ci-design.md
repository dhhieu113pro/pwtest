# CI and scheduled runs

GitHub Actions runs the counter browser and API smoke suite and the repository tests on same-repository pull requests, by manual dispatch, and daily on the default branch. The smoke suite controls the job result and uploads its HTML and JSON report and any failure evidence. The hosted runner uses its installed Chrome and a pinned checkout of the private pwterm dependency.
