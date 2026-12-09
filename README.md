<img src="images/icon.png" width="128" alt="k8s-ref logo">

# k8s-ref

Resolves references between Kubernetes, OpenShift, Argo CD and Helm manifests in the workspace, without a cluster.

- F12 / Cmd+Click on a reference jumps to the file with the matching `kind` + `metadata.name`.
- Hover shows the defining file(s). On `metadata.name` it shows the number of references.
- Shift+F12 on `metadata.name`: all references.
- Status bar `k8s-ref <n>`: number of files with Kubernetes objects or references, click to reindex. The tooltip shows how long the last full index took.

Definitions are found in top-level documents, in `kind: List` items and in OpenShift Template `objects`, with any indentation. Unsaved changes are picked up automatically.

## Supported references

- Any map with sibling `kind:` + `name:` (roleRef, subjects, scaleTargetRef, ownerReferences, Route `to`, BuildConfig/DeploymentConfig `from`, sourceRef, ...).
- ServiceAccount: `serviceAccountName`, `serviceAccount`, Argo CD `defaultServiceAccount` (`ns:name`), `system:serviceaccount:<ns>:<name>` (SCC users, RBAC).
- ConfigMap: `configMapRef`, `configMapKeyRef`, `volumes[].configMap`.
- Secret: `secretRef`, `secretKeyRef`, `secretName` (volumes, Ingress/Route TLS), `imagePullSecrets`, `sourceSecret`, `pushSecret`, `pullSecret`.
- Storage: `claimName` (PVC), `volumeName` (PV), `storageClassName`.
- Cluster classes: `priorityClassName`, `runtimeClassName`, `ingressClassName`, `gatewayClassName`.
- Networking: `service.name` (Ingress backend, webhook, APIService), `serviceName`, Gateway API `backendRefs` / `parentRefs`.
- Namespace: `metadata.namespace`, `destination.namespace` (Project and Namespace are treated as equal).
- Argo CD: `spec.project` (also in ApplicationSet templates) -> AppProject.
- Helm: `Chart.yaml` defines a Chart; `dependencies[].name` and Argo CD `source.chart` reference it.

Markdown: fenced ```yaml blocks are evaluated too (e.g. runbooks).

## Settings

- `k8sRef.exclude`: glob patterns that are not indexed. Default: `**/node_modules/**`, `**/vendor/**`, `**/.terraform/**`, `**/charts/**/templates/**`. `files.exclude` is applied as well, and `templates/` folders next to a `Chart.yaml` are always skipped.

## Limits

- Line-based parser: flow-style maps (`secret: {secretName: x}`) are not resolved; content of block scalars (`key: |`) is ignored except for `system:serviceaccount:` strings.
- No Kustomize transformations (`namePrefix`, `namespace`, patches).
- A reference or definition without a namespace matches objects in any namespace.
- Only local `file:` workspaces are supported. In Restricted Mode the workspace value of `k8sRef.exclude` is ignored.

## Install

Download `k8s-ref-0.4.0.vsix` from the [latest release](https://github.com/thomathom/vscode-k8s-ref/releases/latest) and install it:

```bash
code --install-extension k8s-ref-0.4.0.vsix
```

Then run "Developer: Reload Window".

## Build from source

Requires Node.js.

```bash
npx --yes @vscode/vsce@4.1.1 package
```

## License

MIT
