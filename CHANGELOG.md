# Changelog

## 0.4.0

Initial public release.

- Go to Definition, Hover and Find References between Kubernetes, OpenShift, Argo CD and Helm manifests.
- References: kind/name pairs, well-known fields (ServiceAccount, ConfigMap, Secret, PVC, PV, StorageClass, Service, Gateway, Namespace/Project, AppProject, Chart, ...) and `system:serviceaccount:<ns>:<name>` strings.
- Definitions in top-level documents, `kind: List` items and OpenShift Template objects, independent of indentation.
- YAML blocks in Markdown files are evaluated.
- Hovers are untrusted Markdown with escaped values.
- Bounded, cancellable background indexing; debounced incremental updates including unsaved changes.
- Setting `k8sRef.exclude`; `files.exclude` and Helm chart `templates/` folders are respected.
