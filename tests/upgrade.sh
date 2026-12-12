#!/usr/bin/env bash
set -euo pipefail
[[ "$DATABASE_URL" == postgresql://delivery_test*@127.0.0.1:*/postgres ]]
export DATABASE_URL="$DATABASE_URL?schema=upgrade_$RANDOM$RANDOM"
export DIRECT_URL="$DATABASE_URL"
old=$(mktemp -d)
mkdir "$old/migrations"
cp prisma/schema.prisma "$old/"
cp -R prisma/migrations/2026{03,04,05,06,07,08,10,11}* "$old/migrations/"
npx prisma migrate deploy --schema "$old/schema.prisma"
npx prisma db execute --file tests/legacy.sql --schema prisma/schema.prisma
npx prisma db execute --file docs/delivery-preflight.sql --schema prisma/schema.prisma
npm run db:deploy
npx prisma db execute --file tests/legacy-check.sql --schema prisma/schema.prisma
node -e 'const db=new(require("@prisma/client").PrismaClient)();db.store.findUniqueOrThrow({where:{id:"old"}}).finally(()=>db.$disconnect())'
npm run test:db
