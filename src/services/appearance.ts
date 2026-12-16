import "server-only";

import { getPrismaClient } from "@/data/prisma-client";

export async function getAppearance(userId: string) {
  const prisma = await getPrismaClient();
  const preference = await prisma.appearancePreference.findUnique({
    where: { userId },
    select: { pureBlack: true },
  });
  return preference ?? { pureBlack: false };
}

export async function saveAppearance(userId: string, pureBlack: boolean) {
  const prisma = await getPrismaClient();
  return prisma.appearancePreference.upsert({
    where: { userId },
    create: { userId, pureBlack },
    update: { pureBlack },
    select: { pureBlack: true },
  });
}
