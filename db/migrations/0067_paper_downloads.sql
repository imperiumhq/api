update templates set images = '[{"label": "Java 25", "image": "ghcr.io/pterodactyl/yolks:java_25"}]'::jsonb || images
where game = 'minecraft' and software = 'paper' and install_script = $paper$#!/bin/ash
set -e
PROJECT=paper
cd /mnt/server
if [ "${MINECRAFT_VERSION}" = "latest" ]; then
  MINECRAFT_VERSION=$(curl -fsSL https://api.papermc.io/v2/projects/${PROJECT} | jq -r '.versions[-1]')
fi
if [ "${BUILD_NUMBER}" = "latest" ]; then
  BUILD_NUMBER=$(curl -fsSL https://api.papermc.io/v2/projects/${PROJECT}/versions/${MINECRAFT_VERSION} | jq -r '.builds[-1]')
fi
JAR=${PROJECT}-${MINECRAFT_VERSION}-${BUILD_NUMBER}.jar
curl -fsSL -o ${SERVER_JARFILE} https://api.papermc.io/v2/projects/${PROJECT}/versions/${MINECRAFT_VERSION}/builds/${BUILD_NUMBER}/downloads/${JAR}
[ -f server.properties ] || printf 'server-ip=0.0.0.0\nserver-port=25565\n' > server.properties
echo done
$paper$ and images = '[{"label": "Java 21", "image": "ghcr.io/pterodactyl/yolks:java_21"}, {"label": "Java 17", "image": "ghcr.io/pterodactyl/yolks:java_17"}]'::jsonb;

update templates set updated_at = now(), install_script = $paper$#!/bin/ash
set -e
PROJECT=paper
API=https://fill.papermc.io/v3/projects/${PROJECT}
cd /mnt/server
get() { curl -fsSL -A "Imperium (https://imperiumpanel.com)" "$@"; }
stable() { get "${API}/versions/$1/builds" | jq -r 'map(select(.channel == "STABLE")) | max_by(.id) | .id // empty'; }
if [ -z "${MINECRAFT_VERSION}" ] || [ "${MINECRAFT_VERSION}" = "latest" ]; then
  MINECRAFT_VERSION=
  for v in $(get "${API}" | jq -r '[.versions[][] | select(test("^[0-9.]+$"))] | sort_by(split(".") | map(tonumber)) | reverse | .[:10][]'); do
    if [ -n "$(stable "$v")" ]; then
      MINECRAFT_VERSION=$v
      break
    fi
  done
  [ -n "${MINECRAFT_VERSION}" ] || { echo "No stable Paper version was found."; exit 1; }
fi
if [ -z "${BUILD_NUMBER}" ] || [ "${BUILD_NUMBER}" = "latest" ]; then
  BUILD_NUMBER=$(stable "${MINECRAFT_VERSION}")
  [ -n "${BUILD_NUMBER}" ] || BUILD_NUMBER=latest
fi
echo "Installing Paper ${MINECRAFT_VERSION}, build ${BUILD_NUMBER}"
BUILD=$(get "${API}/versions/${MINECRAFT_VERSION}/builds/${BUILD_NUMBER}")
URL=$(printf '%s' "${BUILD}" | jq -r '.downloads["server:default"].url')
SUM=$(printf '%s' "${BUILD}" | jq -r '.downloads["server:default"].checksums.sha256')
get -o "${SERVER_JARFILE}.new" "${URL}"
echo "${SUM}  ${SERVER_JARFILE}.new" | sha256sum -c -
mv "${SERVER_JARFILE}.new" "${SERVER_JARFILE}"
[ -f server.properties ] || printf 'server-ip=0.0.0.0\nserver-port=25565\n' > server.properties
echo done
$paper$
where install_script = $paper$#!/bin/ash
set -e
PROJECT=paper
cd /mnt/server
if [ "${MINECRAFT_VERSION}" = "latest" ]; then
  MINECRAFT_VERSION=$(curl -fsSL https://api.papermc.io/v2/projects/${PROJECT} | jq -r '.versions[-1]')
fi
if [ "${BUILD_NUMBER}" = "latest" ]; then
  BUILD_NUMBER=$(curl -fsSL https://api.papermc.io/v2/projects/${PROJECT}/versions/${MINECRAFT_VERSION} | jq -r '.builds[-1]')
fi
JAR=${PROJECT}-${MINECRAFT_VERSION}-${BUILD_NUMBER}.jar
curl -fsSL -o ${SERVER_JARFILE} https://api.papermc.io/v2/projects/${PROJECT}/versions/${MINECRAFT_VERSION}/builds/${BUILD_NUMBER}/downloads/${JAR}
[ -f server.properties ] || printf 'server-ip=0.0.0.0\nserver-port=25565\n' > server.properties
echo done
$paper$;
