import { auth } from "@clerk/nextjs/server";
import { notFound } from "next/navigation";
import { getTrackDetail } from "@/lib/db/queries";
import { lockBoundary } from "@/lib/planTree";
import { PageShell } from "@/components/pensieve/PageShell";
import { AdjustPlan } from "./AdjustPlan";

export default async function AdjustTrackPage({ params }: { params: Promise<{ id: string }> }) {
  const { userId } = await auth();
  if (!userId) return null;

  const { id } = await params;
  const detail = await getTrackDetail(id, userId);
  if (!detail) notFound();

  return (
    <PageShell className="mx-auto w-full max-w-[1280px]">
      <AdjustPlan
        trackId={id}
        trackTitle={detail.track.title}
        granularity={detail.track.granularity}
        hoursPerWeek={detail.track.hoursPerWeek}
        daysPerWeek={detail.track.daysPerWeek}
        split={detail.track.split}
        instructions={detail.track.instructions ?? undefined}
        materials={detail.materials}
        root={detail.root}
        lockBefore={lockBoundary(detail.root)}
        importText={detail.track.importText ?? undefined}
      />
    </PageShell>
  );
}
