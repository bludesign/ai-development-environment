"use client";

import { CalendarMinus2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState } from "react";

import { DateTime } from "@/components/common/date-time";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { controlPlaneRequest } from "@/lib/control-plane-client";

type Scope =
  | { resource: "BUILDS"; builds: object }
  | { resource: "SESSIONS" | "PLANS"; runs: object }
  | {
      resource: "ANALYTICS_EVENTS" | "CONSOLE_LOGS" | "UNIFIED";
      telemetry: object;
    }
  | { resource: "CRASHES"; crashes: object }
  | { resource: "DSYMS"; dsyms: object };

type Preview = {
  token: string;
  cutoff: string;
  totalCount: number;
  excludedCount: number;
  consoleCount: number;
  analyticsCount: number;
  items: { id: string; label: string; timestamp: string }[];
};

type Outcome = {
  deletedCount: number;
  queuedCount: number;
  failedCount: number;
  error: string | null;
};

const previewQuery = `query PreviewDeleteOlderThan($input: DeleteOlderThanInput!, $previewToken: String, $offset: Int) {
  previewDeleteOlderThan(input: $input, previewToken: $previewToken, offset: $offset) {
    token cutoff totalCount excludedCount consoleCount analyticsCount items { id label timestamp }
  }
}`;

const deleteMutation = `mutation DeleteOlderThan($input: DeleteOlderThanInput!, $previewToken: String!) {
  deleteOlderThan(input: $input, previewToken: $previewToken) { deletedCount queuedCount failedCount error }
}`;

function stalePreview(error: unknown) {
  return (
    error instanceof Error && "code" in error && error.code === "STALE_PREVIEW"
  );
}

type Props = {
  scope: Scope;
  filters: (string | null | undefined | false)[];
  onChanged: () => void | Promise<void>;
};

export function DeleteOlderThanSheet({ scope, filters, onChanged }: Props) {
  const t = useTranslations("ageCleanup");
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  return (
    <Sheet
      open={open}
      onOpenChange={(value) => {
        if (!deleting) setOpen(value);
      }}
    >
      <SheetTrigger asChild>
        <Button variant="outline">
          <CalendarMinus2 />
          {t("action")}
        </Button>
      </SheetTrigger>
      {open && (
        <SheetContent
          className="w-full gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-lg"
          showCloseButton={!deleting}
        >
          <SheetHeader className="border-b pr-12">
            <SheetTitle>{t("action")}</SheetTitle>
            <SheetDescription>
              {t(`description.${scope.resource}`)}
            </SheetDescription>
          </SheetHeader>
          <ReviewForm
            key={JSON.stringify(scope)}
            scope={scope}
            filters={filters}
            onChanged={onChanged}
            deleting={deleting}
            setDeleting={setDeleting}
          />
        </SheetContent>
      )}
    </Sheet>
  );
}

function ReviewForm({
  scope,
  filters,
  onChanged,
  deleting,
  setDeleting,
}: Props & {
  deleting: boolean;
  setDeleting: (value: boolean) => void;
}) {
  const t = useTranslations("ageCleanup");
  const inputId = useId();
  // The parent remounts this form whenever the page scope changes.
  const [reviewScope] = useState(scope);
  const [days, setDays] = useState("30");
  const [version, setVersion] = useState(0);
  const [notice, setNotice] = useState("");
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const number = Number(days);
  const valid =
    /^\d+$/.test(days) &&
    number > 0 &&
    Number.isSafeInteger(number) &&
    number <= 2147483647;
  const activeFilters = filters.filter(Boolean);

  if (outcome) {
    return (
      <>
        <div className="space-y-2 overflow-y-auto p-4" role="status">
          <p>{t("deleted", { count: outcome.deletedCount })}</p>
          {outcome.queuedCount > 0 && (
            <p>{t("queued", { count: outcome.queuedCount })}</p>
          )}
          {outcome.failedCount > 0 && (
            <p className="text-destructive">
              {t("failed", { count: outcome.failedCount })}
            </p>
          )}
          {outcome.error && (
            <p className="break-words text-destructive">{outcome.error}</p>
          )}
        </div>
        <SheetFooter>
          <SheetClose asChild>
            <Button variant="outline">{t("close")}</Button>
          </SheetClose>
        </SheetFooter>
      </>
    );
  }
  return (
    <>
      <div className="space-y-3 border-b p-4">
        <Label htmlFor={inputId}>{t("days")}</Label>
        <Input
          aria-invalid={!valid}
          disabled={deleting}
          id={inputId}
          min={1}
          step={1}
          type="number"
          value={days}
          onChange={(event) => {
            setDays(event.target.value);
            setNotice("");
          }}
        />
        {!valid && <p className="text-sm text-destructive">{t("invalid")}</p>}
        <div className="text-sm text-muted-foreground">
          {activeFilters.length ? (
            <>
              <span className="font-medium">{t("filters")} </span>
              {activeFilters.join(" · ")}
            </>
          ) : (
            t("all")
          )}
        </div>
        {notice && <p role="status">{notice}</p>}
      </div>
      {valid && (
        <Review
          key={`${number}-${version}`}
          scope={reviewScope}
          days={number}
          deleting={deleting}
          setDeleting={setDeleting}
          retry={(stale) => {
            setNotice(stale ? t("stale") : "");
            setVersion((value) => value + 1);
          }}
          finish={(result) => {
            setOutcome(result);
            void onChanged();
          }}
        />
      )}
    </>
  );
}

function Review({
  scope,
  days,
  deleting,
  setDeleting,
  retry,
  finish,
}: {
  scope: Scope;
  days: number;
  deleting: boolean;
  setDeleting: (value: boolean) => void;
  retry: (stale: boolean) => void;
  finish: (outcome: Outcome) => void;
}) {
  const t = useTranslations("ageCleanup");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [paging, setPaging] = useState(false);
  const pageRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const data = await controlPlaneRequest<{
          previewDeleteOlderThan: Preview;
        }>(
          previewQuery,
          { input: { ...scope, days } },
          { signal: controller.signal, timeoutMs: null },
        );
        if (!controller.signal.aborted) setPreview(data.previewDeleteOlderThan);
      } catch (value) {
        if (!controller.signal.aborted)
          setError(value instanceof Error ? value.message : String(value));
      }
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      pageRequest.current?.abort();
    };
  }, [scope, days]);

  async function more() {
    if (!preview || pageRequest.current) return;
    const controller = new AbortController();
    pageRequest.current = controller;
    setPaging(true);
    try {
      const data = await controlPlaneRequest<{
        previewDeleteOlderThan: Preview;
      }>(
        previewQuery,
        {
          input: { ...scope, days },
          previewToken: preview.token,
          offset: preview.items.length,
        },
        { signal: controller.signal, timeoutMs: null },
      );
      if (controller.signal.aborted) return;
      setPreview({
        ...data.previewDeleteOlderThan,
        items: [...preview.items, ...data.previewDeleteOlderThan.items],
      });
    } catch (value) {
      if (controller.signal.aborted) return;
      if (stalePreview(value)) retry(true);
      else setError(value instanceof Error ? value.message : String(value));
    } finally {
      pageRequest.current = null;
      if (!controller.signal.aborted) setPaging(false);
    }
  }

  async function confirm() {
    if (!preview?.totalCount || deleting || paging || error) return;
    setDeleting(true);
    try {
      const data = await controlPlaneRequest<{ deleteOlderThan: Outcome }>(
        deleteMutation,
        { input: { ...scope, days }, previewToken: preview.token },
        { timeoutMs: null },
      );
      finish(data.deleteOlderThan);
    } catch (value) {
      if (stalePreview(value)) retry(true);
      else setError(value instanceof Error ? value.message : String(value));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
        {error && (
          <div role="alert" className="space-y-2">
            <p className="break-words text-destructive">{error}</p>
            <Button variant="outline" onClick={() => retry(false)}>
              {t("retry")}
            </Button>
          </div>
        )}
        {!preview && !error && (
          <p role="status" className="flex items-center gap-2">
            <Spinner />
            {t("loading")}
          </p>
        )}
        {preview && (
          <>
            <div className="space-y-1" aria-live="polite">
              <h3 className="font-medium">
                {t("matching", { count: preview.totalCount })}
              </h3>
              <p className="text-muted-foreground">
                {t("before")}{" "}
                <DateTime value={preview.cutoff} kind="long" hover={false} />
              </p>
              {scope.resource === "UNIFIED" && (
                <p>
                  {t("sources", {
                    console: preview.consoleCount,
                    analytics: preview.analyticsCount,
                  })}
                </p>
              )}
              {preview.excludedCount > 0 && (
                <p>{t("excluded", { count: preview.excludedCount })}</p>
              )}
            </div>
            {preview.items.length > 0 && (
              <ul className="divide-y rounded-lg border px-3">
                {preview.items.map((item) => (
                  <li key={item.id} className="space-y-1 py-2">
                    <p
                      className="line-clamp-3 break-words font-medium"
                      title={item.label}
                    >
                      {item.label}
                    </p>
                    <DateTime
                      value={item.timestamp}
                      className="text-xs text-muted-foreground"
                      hover={false}
                    />
                  </li>
                ))}
              </ul>
            )}
            {preview.items.length < preview.totalCount && !error && (
              <Button
                variant="outline"
                disabled={paging || deleting}
                onClick={more}
              >
                {paging && <Spinner />}
                {t("more")}
              </Button>
            )}
          </>
        )}
      </div>
      <SheetFooter className="flex-row justify-end border-t">
        <SheetClose asChild>
          <Button variant="outline" disabled={deleting}>
            {t("cancel")}
          </Button>
        </SheetClose>
        <Button
          variant="destructive"
          onClick={confirm}
          disabled={
            !preview?.totalCount || deleting || paging || Boolean(error)
          }
        >
          {deleting && <Spinner />}
          {t("delete", { count: preview?.totalCount ?? 0 })}
        </Button>
      </SheetFooter>
    </>
  );
}
