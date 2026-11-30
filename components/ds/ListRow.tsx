import Feather from '@expo/vector-icons/Feather';
import type { ReactNode } from 'react';
import { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { useLanguage } from '../../contexts/LanguageContext';
import { useColors } from '../../contexts/ThemeContext';
import { theme, type Colors } from '../../lib/theme';

// Fixed glyph size from the List Row DS master; no scale token exists.
const ICON_GLYPH = 18;
// Fixed selected-marker width from the List Row DS master.
const MARKER_WIDTH = 3;

export type ListRowProps = {
  place: string;
  category?: string;
  amount: string;
  amountLoading?: boolean;
  equivalent?: string;
  kind?: 'default' | 'exception';
  icon?: ReactNode;
  iconEmoji?: string;
  showChevron?: boolean;
  selected?: boolean;
  // Optional extra segment appended to the accessibility label (e.g. a matching
  // or item count) so screen readers hear it alongside the place and amount.
  accessibilityExtra?: string;
  // When set, the row announces an expanded/collapsed state. Omit for rows that
  // do not expand so no misleading state is reported.
  expanded?: boolean;
  onPress?: () => void;
  onLongPress?: () => void;
};

export function ListRow({
  place,
  category,
  amount,
  amountLoading = false,
  equivalent,
  kind = 'default',
  icon,
  iconEmoji,
  showChevron = true,
  selected = false,
  accessibilityExtra,
  expanded,
  onPress,
  onLongPress,
}: ListRowProps) {
  const { t } = useLanguage();
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors as Colors), [colors]);
  const [hovered, setHovered] = useState(false);
  const isException = kind === 'exception';
  const visibleIconEmoji = iconEmoji?.trim() ?? '';
  const accessibilityParts = [place.trim(), amount.trim()];

  if (isException) {
    accessibilityParts.push(t('common.refundOrTopUp'));
  }

  const extraLabel = accessibilityExtra?.trim() ?? '';
  if (extraLabel.length > 0) {
    accessibilityParts.push(extraLabel);
  }

  const accessibilityLabel = accessibilityParts
    .filter((part) => part.length > 0)
    .join(', ');
  const accessibilityState =
    expanded === undefined ? { selected } : { expanded, selected };

  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onLongPress={onLongPress}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        hovered && styles.hovered,
        pressed && styles.pressed,
        selected && styles.selected,
      ]}
    >
      {selected ? <View style={styles.selectedMarker} /> : null}

      <View style={styles.iconCircle}>
        {isException ? (
          <Feather
            color={colors.icon.secondary}
            name="repeat"
            size={ICON_GLYPH}
          />
        ) : visibleIconEmoji ? (
          <Text style={styles.iconEmoji}>{visibleIconEmoji}</Text>
        ) : (
          icon
        )}
      </View>

      <View style={styles.textBlock}>
        <Text ellipsizeMode="tail" numberOfLines={1} style={styles.place}>
          {place}
        </Text>
        {category ? (
          <Text
            ellipsizeMode="tail"
            numberOfLines={1}
            style={styles.category}
          >
            {category}
          </Text>
        ) : null}
      </View>

      <View style={styles.amountBlock}>
        {amountLoading ? (
          <ActivityIndicator color={colors.icon.secondary} size="small" />
        ) : (
          <Text
            numberOfLines={1}
            style={isException ? styles.exceptionAmount : styles.amount}
          >
            {amount}
          </Text>
        )}
        {equivalent ? (
          <Text numberOfLines={1} style={styles.equivalent}>
            {equivalent}
          </Text>
        ) : null}
      </View>

      {showChevron ? (
        <Feather
          color={colors.icon.secondary}
          name="chevron-right"
          size={theme.scale.size.iconSm}
        />
      ) : null}
    </Pressable>
  );
}

const makeStyles = (c: Colors) =>
  StyleSheet.create({
    amount: {
      ...theme.type.amountRow,
      color: c.text.primary,
      fontVariant: [...theme.type.amountRow.fontVariant],
      textAlign: 'right',
    },
    amountBlock: {
      alignItems: 'flex-end',
      gap: theme.scale.stroke.hairline,
    },
    category: {
      ...theme.type.captionDefault,
      color: c.text.secondary,
    },
    equivalent: {
      ...theme.type.amountSecondary,
      color: c.text.secondary,
      fontVariant: [...theme.type.amountSecondary.fontVariant],
      textAlign: 'right',
    },
    exceptionAmount: {
      ...theme.type.amountRowException,
      color: c.finance.inflow.content,
      fontVariant: [...theme.type.amountRowException.fontVariant],
      textAlign: 'right',
    },
    hovered: {
      backgroundColor: c.state.hover,
    },
    iconCircle: {
      alignItems: 'center',
      backgroundColor: c.surface.muted,
      borderRadius: theme.scale.radius.pill,
      height: theme.scale.size.iconCircle,
      justifyContent: 'center',
      width: theme.scale.size.iconCircle,
    },
    iconEmoji: {
      fontSize: ICON_GLYPH,
      textAlign: 'center',
    },
    place: {
      ...theme.type.bodyStrong,
      color: c.text.primary,
    },
    pressed: {
      backgroundColor: c.state.pressed,
    },
    row: {
      alignItems: 'center',
      alignSelf: 'stretch',
      flexDirection: 'row',
      gap: theme.scale.space[3],
      height: theme.scale.size.rowHeight,
      paddingHorizontal: theme.scale.space[3],
      position: 'relative',
    },
    selected: {
      backgroundColor: c.surface.selected,
    },
    selectedMarker: {
      backgroundColor: c.action.primary.fill,
      borderRadius: theme.scale.radius.pill,
      height: theme.scale.size.touchTarget,
      left: 0,
      position: 'absolute',
      top:
        (theme.scale.size.rowHeight - theme.scale.size.touchTarget) / 2,
      width: MARKER_WIDTH,
    },
    textBlock: {
      flex: 1,
      gap: theme.scale.stroke.hairline,
    },
  });
