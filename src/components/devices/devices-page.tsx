"use client";

import { Download, Plus, Smartphone, Trash2 } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ConfirmationDialog } from "@/components/confirmation-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { DateTime } from "@/components/common/date-time";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Link, useRouter } from "@/i18n/navigation";
import { formatAppleOsVersion } from "@/lib/apple-device";
import { downloadBlob } from "@/lib/browser-utils";
import {
  controlPlaneRequest,
  controlPlaneSubscriptions,
} from "@/lib/control-plane-client";

import { IosDeviceStatusBadge } from "./status-badge";
import type { IosDeviceSummary } from "./types";
import { IOS_DEVICE_LIST_FIELDS } from "./types";
import {
  APNS_REGISTRATION_FIELDS,
  ApnsDevicesCard,
  type ApnsRegistrationSummary,
} from "./apns-devices-card";

const STATUSES = [
  "ALL",
  "PENDING",
  "REGISTERING",
  "REGISTERED",
  "REGISTRATION_FAILED",
  "REJECTED",
] as const;

const SORTS = ["NAME", "NEWEST", "LAST_SEEN"] as const;
const EXPORT_URL = "/api/ios/devices/export.tsv";

export function DevicesPage() {
  const t = useTranslations("devices");
  const tc = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const [devices, setDevices] = useState<IosDeviceSummary[]>([]);
  const [apnsRegistrations, setApnsRegistrations] = useState<
    ApnsRegistrationSummary[]
  >([]);
  const [status, setStatus] = useState<(typeof STATUSES)[number]>("ALL");
  const [sort, setSort] = useState<(typeof SORTS)[number]>("NAME");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestSequence = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestSequence.current;
    setLoading(true);
    try {
      const data = await controlPlaneRequest<{
        iosDevices: IosDeviceSummary[];
        apnsRegistrations?: ApnsRegistrationSummary[];
      }>(
        `query IosDevices($status: IosDeviceStatus) {
          iosDevices(status: $status) { ${IOS_DEVICE_LIST_FIELDS} }
          apnsRegistrations { ${APNS_REGISTRATION_FIELDS} }
        }`,
        { status: status === "ALL" ? null : status },
      );
      if (requestId === requestSequence.current) {
        setDevices(data.iosDevices);
        setSelectedIds(
          (previous) =>
            new Set(
              data.iosDevices
                .filter(({ id }) => previous.has(id))
                .map(({ id }) => id),
            ),
        );
        setApnsRegistrations(data.apnsRegistrations ?? []);
        setError(null);
      }
    } catch (value) {
      if (requestId === requestSequence.current) {
        setError(value instanceof Error ? value.message : String(value));
      }
    } finally {
      if (requestId === requestSequence.current) setLoading(false);
    }
  }, [status]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => {
      window.clearTimeout(timer);
      requestSequence.current += 1;
    };
  }, [load]);

  useEffect(
    () =>
      controlPlaneSubscriptions().subscribe<{
        iosDevicesChanged: { id: string | null };
      }>(
        {
          query: "subscription IosDevicesChanged { iosDevicesChanged { id } }",
        },
        {
          next: () => void load(),
          error: () => undefined,
          complete: () => undefined,
        },
      ),
    [load],
  );

  const sorted = useMemo(
    () =>
      [...devices].sort((first, second) => {
        if (sort === "NAME") {
          return first.displayName.localeCompare(second.displayName, locale);
        }
        if (sort === "LAST_SEEN") {
          return (
            Date.parse(second.lastSeenAt ?? "1970-01-01") -
            Date.parse(first.lastSeenAt ?? "1970-01-01")
          );
        }
        return Date.parse(second.createdAt) - Date.parse(first.createdAt);
      }),
    [devices, locale, sort],
  );

  const selected = sorted.filter(({ id }) => selectedIds.has(id));
  const exportable = selected.filter(({ status }) => status !== "REJECTED");
  const registering = selected.some(({ status }) => status === "REGISTERING");

  async function exportSelected() {
    if (!exportable.length || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(EXPORT_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: exportable.map(({ id }) => id) }),
      });
      if (!response.ok)
        throw new Error(t("exportFailed", { status: response.status }));
      downloadBlob(await response.blob(), "ios-devices.txt");
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  }

  async function deleteSelected() {
    if (!selected.length || registering || busy) return;
    setBusy(true);
    setError(null);
    try {
      await controlPlaneRequest(
        "mutation DeleteIosDevices($ids: [ID!]!) { deleteIosDevices(ids: $ids) }",
        { ids: selected.map(({ id }) => id) },
      );
      setSelectedIds(new Set());
      await load();
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mx-auto flex w-full max-w-[1500px] flex-col gap-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {t("title")}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("description")}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {selected.length > 0 ? (
            <>
              <Button
                disabled={busy || loading || !exportable.length}
                onClick={exportSelected}
                variant="outline"
              >
                <Download /> {t("exportSelected", { count: exportable.length })}
              </Button>
              <ConfirmationDialog
                actionLabel={t("delete")}
                cancelLabel={tc("cancel")}
                description={t("deleteSelectedDescription")}
                onConfirm={deleteSelected}
                title={t("deleteSelectedTitle", { count: selected.length })}
                trigger={
                  <Button
                    disabled={busy || loading || registering}
                    variant="destructive"
                  >
                    <Trash2 /> {t("deleteSelected", { count: selected.length })}
                  </Button>
                }
              />
            </>
          ) : (
            <Button asChild variant="outline">
              <a href={EXPORT_URL}>
                <Download /> {t("export")}
              </a>
            </Button>
          )}
          <Button asChild>
            <Link href="/system/devices/enroll">
              <Plus /> {t("addDevice")}
            </Link>
          </Button>
        </div>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap gap-3">
        <Select
          disabled={busy}
          onValueChange={(value) => {
            if (value === status) return;
            requestSequence.current += 1;
            setDevices([]);
            setSelectedIds(new Set());
            setLoading(true);
            setStatus(value as typeof status);
          }}
          value={status}
        >
          <SelectTrigger aria-label={t("filterStatus")} className="w-52">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUSES.map((value) => (
              <SelectItem key={value} value={value}>
                {value === "ALL" ? t("allStatuses") : t(`status.${value}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          onValueChange={(value) => setSort(value as typeof sort)}
          value={sort}
        >
          <SelectTrigger aria-label={t("sort")} className="w-52">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SORTS.map((value) => (
              <SelectItem key={value} value={value}>
                {t(`sortOption.${value}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {registering && (
        <p className="text-sm text-muted-foreground">
          {t("registeringSelection")}
        </p>
      )}
      {exportable.length < selected.length && (
        <p className="text-sm text-muted-foreground">
          {t("rejectedSelection")}
        </p>
      )}
      {loading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner /> {t("loading")}
        </div>
      ) : sorted.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Smartphone />
            </EmptyMedia>
            <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
            <EmptyDescription>{t("emptyDescription")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <Card className="gap-0 py-0">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-10">
                  <Checkbox
                    aria-label={t("selectAll")}
                    checked={
                      selected.length === sorted.length ||
                      (selected.length > 0 && "indeterminate")
                    }
                    disabled={busy}
                    onCheckedChange={(checked) =>
                      setSelectedIds(
                        new Set(checked ? sorted.map(({ id }) => id) : []),
                      )
                    }
                  />
                </TableHead>
                <TableHead>{t("device")}</TableHead>
                <TableHead>{t("statusLabel")}</TableHead>
                <TableHead>{t("hardware")}</TableHead>
                <TableHead>{t("lastIp")}</TableHead>
                <TableHead>{t("enrolled")}</TableHead>
                <TableHead>{t("registered")}</TableHead>
                <TableHead>{t("lastSeen")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sorted.map((device) => (
                <TableRow
                  aria-label={t("viewDevice", { name: device.displayName })}
                  className="cursor-pointer focus-visible:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  key={device.id}
                  onClick={() => router.push(`/system/devices/${device.id}`)}
                  onKeyDown={(event) => {
                    if (
                      event.target === event.currentTarget &&
                      (event.key === "Enter" || event.key === " ")
                    ) {
                      event.preventDefault();
                      router.push(`/system/devices/${device.id}`);
                    }
                  }}
                  role="link"
                  tabIndex={0}
                >
                  <TableCell onClick={(event) => event.stopPropagation()}>
                    <Checkbox
                      aria-label={t("selectDevice", {
                        name: device.displayName,
                      })}
                      checked={selectedIds.has(device.id)}
                      disabled={busy}
                      onCheckedChange={(checked) => {
                        setSelectedIds((previous) => {
                          const next = new Set(previous);
                          if (checked) next.add(device.id);
                          else next.delete(device.id);
                          return next;
                        });
                      }}
                    />
                  </TableCell>
                  <TableCell className="min-w-52 whitespace-normal">
                    <Link
                      className="font-medium hover:underline"
                      href={`/system/devices/${device.id}`}
                      onClick={(event) => event.stopPropagation()}
                    >
                      {device.displayName}
                    </Link>
                    <div className="font-mono text-xs text-muted-foreground">
                      {device.maskedUdid}
                    </div>
                  </TableCell>
                  <TableCell>
                    <IosDeviceStatusBadge
                      label={t(`status.${device.status}`)}
                      status={device.status}
                    />
                  </TableCell>
                  <TableCell>
                    <div>{device.productName ?? t("unavailable")}</div>
                    <div className="text-xs text-muted-foreground">
                      {device.osVersion
                        ? formatAppleOsVersion(device.osVersion)
                        : t("unavailable")}
                    </div>
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {device.lastIpAddress ?? t("unavailable")}
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    <DateTime value={device.createdAt} />
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    <DateTime value={device.registeredAt} />
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    <DateTime value={device.lastSeenAt} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      <ApnsDevicesCard registrations={apnsRegistrations} onChanged={load} />
    </section>
  );
}
