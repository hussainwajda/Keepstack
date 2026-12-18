import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { LoadingRegion } from "@/components/skeletons";

/**
 * The resource monitor fans out to one history query per metric, so it needs a boundary for
 * the router to paint instantly — same reason as every other `loading.tsx` here. The skeleton
 * mirrors the real layout, including the chart's height, so nothing jumps when data lands.
 */
export default function Loading() {
  return (
    <LoadingRegion label="Loading resources">
      <div className="mb-5 grid gap-3">
        <Skeleton className="h-3.5 w-28" />
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="grid gap-2">
            <Skeleton className="h-6 w-32" />
            <div className="flex items-center gap-1.5">
              <Skeleton className="h-5 w-20 rounded-full" />
              <Skeleton className="h-5 w-24 rounded-full" />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Skeleton className="h-8 w-32" />
            <Skeleton className="h-8 w-24" />
          </div>
        </div>
      </div>

      <div className="grid gap-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Card key={i} className="gap-1 py-3">
              <CardContent className="grid gap-1.5">
                <Skeleton className="h-6 w-12" />
                <Skeleton className="h-3 w-20" />
              </CardContent>
            </Card>
          ))}
        </div>

        <div className="grid items-start gap-4 lg:grid-cols-2">
          {Array.from({ length: 2 }).map((_, i) => (
            <Card key={i}>
              <CardContent className="grid gap-4">
                <div className="grid gap-2">
                  <Skeleton className="h-4 w-28" />
                  <Skeleton className="h-3 w-full max-w-sm" />
                  <Skeleton className="h-7 w-32" />
                  <Skeleton className="h-2.5 w-full rounded-full" />
                </div>
                <Skeleton className="h-[190px] w-full" />
                <div className="grid gap-2 border-t pt-3">
                  <Skeleton className="h-3 w-24" />
                  <Skeleton className="h-3 w-full" />
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      </div>
    </LoadingRegion>
  );
}
