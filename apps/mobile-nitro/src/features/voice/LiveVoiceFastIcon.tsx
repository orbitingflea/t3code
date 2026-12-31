import { type ColorValue, View } from "nitro-ui-renderer";

import { Icon } from "../../ui/Icon.tsx";

export function LiveVoiceFastIcon(props: { readonly size: number; readonly color: ColorValue }) {
  const { size, color } = props;
  const waveSize = Math.max(10, Math.round(size * 0.88));
  const badgeSize = Math.max(8, Math.round(size * 0.54));
  return (
    <View layout={{ width: size, height: size }}>
      <View
        layout={{
          position: "absolute",
          top: 0,
          left: 0,
          width: waveSize,
          height: waveSize,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Icon name="waveform" size={waveSize} color={color} />
      </View>
      <View
        layout={{
          position: "absolute",
          right: 0,
          bottom: 0,
          width: badgeSize,
          height: badgeSize,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Icon name="bolt" size={badgeSize} color={color} />
      </View>
    </View>
  );
}
