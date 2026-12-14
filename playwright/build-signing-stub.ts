import type { Page } from "@playwright/test";

import { ids } from "../scripts/mock-data/ids";

const team = { id: "ACME123456", name: "Acme" };
const sha1 = "A".repeat(40);
const appGroups = ["group.com.acme.mobile.crashes"];
const bundles = [
  {
    name: "AcmeApp",
    bundleId: "com.acme.mobile",
    relativePath: "AcmeApp.app",
    embeddedProfileUuid: "11111111-1111-4111-8111-111111111111",
    embeddedProfileName: "AcmeApp Development",
  },
  {
    name: "AcmeCrashReporter",
    bundleId: "com.acme.mobile.crashes",
    relativePath: "AcmeApp.app/Extensions/AcmeCrashReporter.appex",
    embeddedProfileUuid: "22222222-2222-4222-8222-222222222222",
    embeddedProfileName: "AcmeCrashReporter Development",
  },
];
const profiles = bundles.map((bundle) => ({
  uuid: bundle.embeddedProfileUuid,
  name: bundle.embeddedProfileName,
  teamId: team.id,
  teamName: team.name,
  bundleId: bundle.bundleId,
  type: "DEVELOPMENT",
  platforms: ["iOS"],
  expiresAt: "2027-06-01T00:00:00.000Z",
  expired: false,
  xcodeManaged: false,
  certificateSha1s: [sha1],
  appGroups,
}));

export async function stubBuildSigning(page: Page) {
  await page.route("**/api/graphql", async (route) => {
    const query = route.request().postDataJSON()?.query as string | undefined;
    const respond = (data: unknown) => route.fulfill({ json: { data } });
    if (query?.includes("buildSigningOptions(")) {
      return respond({
        buildSigningOptions: {
          teams: [team],
          identities: [
            { name: "Apple Development: Alex Chen", sha1, teamId: team.id },
          ],
          bundles: bundles.map((bundle) => ({
            ...bundle,
            platform: "iOS",
            appGroups,
          })),
          profiles,
        },
      });
    }
    if (query?.includes("InspectBuildSigningRequirements(")) {
      return respond({
        inspectBuildSource: {
          signingRequirements: bundles.map(({ name, bundleId }) => ({
            name,
            bundleId,
            target: name,
            platform: "iOS",
            teamId: team.id,
            provisioningProfileSpecifier: null,
          })),
        },
      });
    }
    if (query?.includes("query ExportSigningInventory {")) {
      const installedAgents = [{ id: ids.agents.studio }];
      const distribution = profiles.map((profile) => ({
        ...profile,
        name: profile.name.replace("Development", "App Store"),
        profileType: "APP_STORE",
        installedAgents,
      }));
      return respond({
        signingAgents: [{ supported: true }],
        signingCertificates: [
          {
            name: "Apple Distribution: Acme",
            sha1,
            teamId: team.id,
            hasPrivateKey: true,
            installedAgents,
          },
        ],
        // The same name and expiry do not guarantee identical App Group permissions.
        signingProfiles: [
          ...distribution,
          {
            ...distribution[1],
            uuid: "33333333-3333-4333-8333-333333333333",
            appGroups: [],
          },
        ],
      });
    }
    return route.fallback();
  });
}
