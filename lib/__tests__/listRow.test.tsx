import { describe, expect, jest, test } from '@jest/globals';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

jest.mock('../../contexts/LanguageContext', () => ({
  useLanguage: () => ({ locale: 'en', t: (key: string) => key }),
}));

jest.mock('../../contexts/ThemeContext', () => ({
  useColors: () => require('../theme').theme.color,
}));

jest.mock('@expo/vector-icons/Feather', () => {
  const React = require('react');
  const ReactNative = require('react-native');
  return {
    __esModule: true,
    default: (props: { name: string }) =>
      React.createElement(ReactNative.Text, null, props.name),
  };
});

import { ListRow } from '../../components/ds/ListRow';

function render(element: React.ReactElement): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(element);
  });
  return renderer;
}

function button(renderer: ReactTestRenderer) {
  return renderer.root.find(
    (node) => node.props.accessibilityRole === 'button',
  );
}

describe('ListRow accessibility', () => {
  test('appends the extra segment and announces a collapsed state', () => {
    const renderer = render(
      <ListRow
        accessibilityExtra="2 of 5 items match"
        amount="15,00 EUR"
        expanded={false}
        place="Lidl"
      />,
    );

    const row = button(renderer);
    // Name, amount and the matching count are all spoken, in that order.
    expect(row.props.accessibilityLabel).toBe(
      'Lidl, 15,00 EUR, 2 of 5 items match',
    );
    expect(row.props.accessibilityState).toEqual({
      expanded: false,
      selected: false,
    });
  });

  test('announces an expanded state when expanded', () => {
    const renderer = render(
      <ListRow amount="15,00 EUR" expanded place="Lidl" />,
    );

    expect(button(renderer).props.accessibilityState).toEqual({
      expanded: true,
      selected: false,
    });
  });

  test('omits expansion state and extra when not provided', () => {
    const renderer = render(<ListRow amount="15,00 EUR" place="Lidl" />);

    const row = button(renderer);
    expect(row.props.accessibilityLabel).toBe('Lidl, 15,00 EUR');
    // No `expanded` key at all, so no misleading state is reported.
    expect(row.props.accessibilityState).toEqual({ selected: false });
  });

  test('ignores a blank extra segment', () => {
    const renderer = render(
      <ListRow accessibilityExtra="   " amount="1,00 EUR" place="Shop" />,
    );

    expect(button(renderer).props.accessibilityLabel).toBe('Shop, 1,00 EUR');
  });
});
