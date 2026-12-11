#!/usr/bin/env bash
# Construit, pousse et déploie les fonctions OpenFaaS (stack.yml).
# Prérequis : scripts/setup-cluster.sh puis scripts/setup-secrets.sh.
set -euo pipefail
cd "$(dirname "$0")/../functions"
export TAG=${TAG:-$(date +%Y%m%d%H%M%S)}   # tag unique => mise à jour effective des pods
[ -d template/node22 ] || faas-cli template store pull node22
REGISTRY=localhost:5050 faas-cli build -f stack.yml "$@"
REGISTRY=localhost:5050 faas-cli push -f stack.yml "$@"
REGISTRY=172.28.0.1:5050 faas-cli deploy -f stack.yml "$@"
for fn in $(faas-cli list -q); do kubectl -n openfaas-fn rollout status "deploy/$fn" --timeout=180s; done
