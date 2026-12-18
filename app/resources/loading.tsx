import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { LoadingRegion } from "@/components/skeletons";

export default function Loading() {
  return (
    <LoadingRegion label="Loading resources">
      <div className="mb-5 grid gap-2">
        <Skeleton className="h-6 w-32" />
        <Skeleton className="h-4 w-80 max-w-full" />
      </div>

      <div className="grid gap-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Card key={i} className="gap-1 py-3">
              <CardContent className="grid gap-1.5">
                <Skeleton className="h-6 w-10" />
                <Skeleton className="h-3 w-24" />
              </CardContent>
            </Card>
          ))}
        </div>

        <Card className="py-0">
          <ul className="divide-y">
            {Array.from({ length: 5 }).map((_, i) => (
              <li
                key={i}
                className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_auto] sm:items-center sm:gap-4"
              >
                <div className="grid gap-1.5">
                  <Skeleton className="h-3.5 w-32" />
                  <Skeleton className="h-4 w-20 rounded-full" />
                </div>
                <div className="grid gap-1.5">
                  <Skeleton className="h-3 w-full" />
                  <Skeleton className="h-2 w-full rounded-full" />
                  <Skeleton className="h-3 w-40" />
                </div>
                <Skeleton className="h-7 w-16" />
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </LoadingRegion>
  );
}
