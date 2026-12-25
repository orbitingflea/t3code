import {
  formatPercent,
  metricValue,
  pressureLevel,
} from "@t3tools/client-runtime/fork/host-monitor";
import {
  type LoadLevel,
  memoryUsage,
  mountFraction,
  shownMounts,
} from "@t3tools/client-runtime/fork/host-monitor-view";
import type { HostMonitorMode, HostMonitorSnapshot } from "@t3tools/contracts/fork/hostMonitor";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { Text, View } from "nitro-ui-renderer";

import { colorWithAlpha, type Theme, useTheme } from "../../ui/theme.ts";

const RING = 72;
const STROKE = 6;
const HALF = RING / 2;
const FILL_LAYOUT = { position: "absolute", top: 0, left: 0, width: RING, height: RING } as const;

/** The text color of a number at `level`. */
export function loadColor(theme: Theme, level: LoadLevel): string {
  if (level === "critical") return theme.danger;
  if (level === "warning") return theme.warningForeground;
  return level === "idle" ? theme.muted : theme.foreground;
}

/** One half of the ring at a time: a half ring turned into its half of the circle, clipped there. */
function HalfArc(props: {
  readonly side: "left" | "right";
  readonly degrees: number;
  readonly color: string;
}) {
  const right = props.side === "right";
  return (
    <View
      layout={{
        position: "absolute",
        top: 0,
        left: right ? HALF : 0,
        width: HALF,
        height: RING,
        overflow: "hidden",
      }}
    >
      <View layout={{ ...FILL_LAYOUT, left: right ? -HALF : 0 }} style={{ rotate: props.degrees }}>
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: right ? 0 : HALF,
            width: HALF,
            height: RING,
            overflow: "hidden",
          }}
        >
          <View
            layout={{ ...FILL_LAYOUT, left: right ? 0 : -HALF, borderWidth: STROKE }}
            style={{ borderColor: props.color, cornerRadius: HALF }}
          />
        </View>
      </View>
    </View>
  );
}

function RoundCap(props: { readonly degrees: number; readonly color: string }) {
  const angle = (props.degrees * Math.PI) / 180;
  const radius = HALF - STROKE / 2;
  return (
    <View
      layout={{
        position: "absolute",
        left: radius + radius * Math.sin(angle),
        top: radius - radius * Math.cos(angle),
        width: STROKE,
        height: STROKE,
      }}
      style={{ background: props.color, cornerRadius: STROKE / 2 }}
    />
  );
}

function RingGauge(props: { readonly fraction: number | null }) {
  const theme = useTheme();
  const level = pressureLevel(props.fraction);
  const degrees = Math.max(0, Math.min(1, props.fraction ?? 0)) * 360;
  const color =
    level === "normal"
      ? theme.appearance === "dark"
        ? "#5ba892"
        : "#2d7d68"
      : loadColor(theme, level);
  return (
    <View layout={{ width: RING, height: RING, alignItems: "center", justifyContent: "center" }}>
      <View
        layout={{ ...FILL_LAYOUT, borderWidth: STROKE }}
        style={{ borderColor: colorWithAlpha(theme.foreground, 0.08), cornerRadius: HALF }}
      />
      {degrees > 0 ? (
        <>
          <HalfArc side="right" degrees={Math.min(degrees, 180)} color={color} />
          {degrees > 180 ? <HalfArc side="left" degrees={degrees - 180} color={color} /> : null}
          <RoundCap degrees={0} color={color} />
          {degrees > 180 ? <RoundCap degrees={180} color={color} /> : null}
          <RoundCap degrees={degrees} color={color} />
        </>
      ) : null}
      <Text
        fontSize={16}
        fontWeight="semibold"
        color={props.fraction === null ? theme.muted : loadColor(theme, level)}
      >
        {formatPercent(props.fraction === null ? null : props.fraction * 100)}
      </Text>
    </View>
  );
}

function Vital(props: {
  readonly title: string;
  readonly fraction: number | null;
  readonly details: ReadonlyArray<string>;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flex: 1, alignItems: "center", gap: 2 }}>
      <RingGauge fraction={props.fraction} />
      <Text fontSize={14} fontWeight="semibold" color={theme.foreground} layout={{ marginTop: 6 }}>
        {props.title}
      </Text>
      {props.details.map((detail) => (
        <Text
          key={detail}
          fontSize={12}
          color={theme.secondary}
          numberOfLines={1}
          textAlign="center"
        >
          {detail}
        </Text>
      ))}
    </View>
  );
}

const formatRate = (value: number | null) => (value === null ? "–" : `${formatBytes(value)}/s`);

export function HostMonitorVitals(props: {
  readonly snapshot: HostMonitorSnapshot;
  readonly mode: HostMonitorMode;
}) {
  const { snapshot, mode } = props;
  const memory = memoryUsage(snapshot, mode);
  const cache = snapshot.memoryCacheBytes;
  return (
    <View layout={{ flexDirection: "row", gap: 8, paddingTop: 16, paddingBottom: 20 }}>
      <Vital
        title="CPU"
        fraction={metricValue(snapshot.cpuTotal, mode)}
        details={[snapshot.cpuCount === 1 ? "1 core" : `${snapshot.cpuCount} cores`]}
      />
      <Vital
        title="Memory"
        fraction={memory.fraction}
        details={[
          ...(memory.used === null
            ? []
            : [`${formatBytes(memory.used)} / ${formatBytes(memory.total)}`]),
          ...(cache === null ? [] : [`Cache ${formatBytes(cache)}`]),
        ]}
      />
      <Vital
        title="Disk"
        fraction={mountFraction(shownMounts(snapshot.mounts)[0])}
        details={[
          `R ${formatRate(metricValue(snapshot.diskReadBytesPerSec, mode))}`,
          `W ${formatRate(metricValue(snapshot.diskWriteBytesPerSec, mode))}`,
        ]}
      />
    </View>
  );
}
