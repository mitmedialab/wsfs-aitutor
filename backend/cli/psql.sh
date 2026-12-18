#!/bin/bash
source "$(dirname "${BASH_SOURCE[0]}")/instance.sh"
sudo docker exec -i "$AI_TUTOR_DB_CONTAINER" /bin/bash -c "psql --username postgres -d postgres"
