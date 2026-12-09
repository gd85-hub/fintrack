import { describe, expect, jest, test } from '@jest/globals';
import { ActivityIndicator, Text } from 'react-native';
import {
  act,
  create,
  type ReactTestRenderer,
} from 'react-test-renderer';

import { ExpenseMiniRow } from '../../components/ExpenseMiniRow';
import { theme as mockTheme } from '../theme';

jest.mock('../../contexts/LanguageContext', () => ({
  useLanguage: () => ({ locale: 'en', t: (key: string) => key }),
}));

jest.mock('../../contexts/ThemeContext', () => ({
  useColors: () => mockTheme.color,
}));

const baseProps = {
  currency: 'EUR',
  date: '2026-11-20',
  description: 'Coffee',
  merchantName: null,
};

async function renderRow(amountProps: {
  amountCents?: number;
  amountLabel?: string;
  amountLoading?: boolean;
}): Promise<ReactTestRenderer> {
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(<ExpenseMiniRow {...baseProps} {...amountProps} />);
  });
  if (!renderer) {
    throw new Error('ExpenseMiniRow renderer was not created.');
  }
  return renderer;
}

function renderedText(renderer: ReactTestRenderer): string[] {
  return renderer.root
    .findAllByType(Text)
    .flatMap((node) => node.props.children)
    .filter((value): value is string => typeof value === 'string');
}

describe('ExpenseMiniRow amount rendering', () => {
  test('preserves the existing formatted integer-cent amount', async () => {
    const renderer = await renderRow({ amountCents: 0 });
    expect(renderedText(renderer)).toContain('0,00 EUR');
    await act(async () => renderer.unmount());
  });

  test('renders an explicit unavailable label without fabricating zero', async () => {
    const renderer = await renderRow({ amountLabel: 'Unavailable' });
    const text = renderedText(renderer);
    expect(text).toContain('Unavailable');
    expect(text).not.toContain('0,00 EUR');
    await act(async () => renderer.unmount());
  });

  test('renders a spinner while the amount is awaiting a rate', async () => {
    const renderer = await renderRow({ amountLoading: true });
    expect(renderer.root.findAllByType(ActivityIndicator)).toHaveLength(1);
    expect(renderedText(renderer)).not.toContain('—');
    await act(async () => renderer.unmount());
  });
});
