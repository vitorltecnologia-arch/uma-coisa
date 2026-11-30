#!/bin/bash
# macOS: dê dois cliques neste arquivo para iniciar.
cd "$(dirname "$0")"
if ! command -v node >/dev/null; then
  echo "O Node.js não está instalado. Instale a versão LTS em https://nodejs.org e abra este arquivo de novo."
  open https://nodejs.org; read -n 1; exit 1
fi
[ -d node_modules ] || { echo "Instalando pela primeira vez, aguarde..."; npm install; }
echo "Uma Coisa Por Vez está ligado. Deixe esta janela aberta para receber os lembretes."
(sleep 2; open http://localhost:3000) &
npm start
