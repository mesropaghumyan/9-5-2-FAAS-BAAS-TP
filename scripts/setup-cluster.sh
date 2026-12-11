#!/usr/bin/env bash
# Crée le cluster k3d "billetterie" (registre local :5050, passerelle OpenFaaS exposée
# sur l'hôte en :8080) puis installe OpenFaaS Community Edition et connecte faas-cli.
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER=billetterie
HELM=${HELM:-$(command -v helm || echo "$HOME/.arkade/bin/helm")}

if ! k3d cluster list | grep -q "^$CLUSTER "; then
  k3d cluster create "$CLUSTER" \
    --registry-create billetterie-registry:0.0.0.0:5050 \
    --registry-config infra/k3d-registries.yaml \
    --subnet 172.28.0.0/16 \
    -p "8080:31112@loadbalancer" \
    --k3s-arg "--disable=traefik@server:0" \
    --wait
fi
kubectl config use-context "k3d-$CLUSTER"

# OpenFaaS CE : le chart 15.x active l'édition Pro par défaut, on la désactive explicitement.
kubectl apply -f https://raw.githubusercontent.com/openfaas/faas-netes/master/namespaces.yml
"$HELM" repo add openfaas https://openfaas.github.io/faas-netes/ >/dev/null 2>&1 || true
"$HELM" repo update openfaas >/dev/null
"$HELM" upgrade --install openfaas openfaas/openfaas -n openfaas --version 15.0.18 \
  --set openfaasPro=false --set operator.create=false \
  --set autoscaler.enabled=false --set dashboard.enabled=false \
  --set functionNamespace=openfaas-fn --set generateBasicAuth=true --set basic_auth=true \
  --set gateway.replicas=1 --set queueWorker.replicas=1 \
  --set functions.imagePullPolicy=IfNotPresent \
  --set prometheus.pvc.enabled=false --set prometheus.resources.requests.memory=128Mi
kubectl -n openfaas rollout status deploy/gateway --timeout=300s
# Le load balancer k3d met quelques secondes à router vers le NodePort
until curl -sf http://127.0.0.1:8080/healthz >/dev/null; do sleep 2; done

# Connexion de faas-cli (le mot de passe admin est généré par le chart, jamais commité)
kubectl -n openfaas get secret basic-auth -o jsonpath='{.data.basic-auth-password}' | base64 --decode \
  | faas-cli login --gateway http://127.0.0.1:8080 --username admin --password-stdin
echo "OpenFaaS prêt sur http://127.0.0.1:8080"
