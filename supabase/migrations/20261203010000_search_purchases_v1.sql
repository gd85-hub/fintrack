-- SEARCH-02C: read-only, account-scoped historical purchase search.
--
-- The function returns one JSON value rather than one row per expense. This
-- keeps PostgREST's row cap from truncating a purchase after its group has
-- been selected. The explicit 5,000-expense / 8 MiB response guards fail the
-- whole call instead of silently returning an incomplete purchase.

create function public.search_purchases_v1(
  p_query text,
  p_page_size integer default 20,
  p_cursor jsonb default null
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = pg_catalog, pg_temp
as $search_purchases_v1$
declare
  v_user_id uuid := auth.uid();
  v_normalized_query text;
  v_tokens text[];
  v_cursor_key_count integer;
  v_cursor_date date;
  v_cursor_created_at timestamptz;
  v_cursor_expense_id uuid;
  v_cursor_kind text;
  v_cursor_group_id uuid;
  v_foundation_column_count integer;
  v_result jsonb;
  v_expense_count integer;
begin
  if v_user_id is null then
    raise exception using
      errcode = '28000',
      message = 'Authenticated account required.';
  end if;

  select count(*)
  into v_foundation_column_count
  from pg_catalog.pg_attribute attribute
  where not attribute.attisdropped
    and attribute.attgenerated = 's'
    and (attribute.attrelid, attribute.attname) in (
      ('public.expenses'::regclass, 'description_norm'),
      ('public.expenses'::regclass, 'raw_name_norm'),
      ('public.expenses'::regclass, 'note_norm'),
      ('public.merchants'::regclass, 'name_norm'),
      ('public.categories'::regclass, 'name_norm'),
      ('public.receipts'::regclass, 'merchant_label_norm')
    );

  if to_regprocedure('public.search_normalize_v1(text)') is null
     or v_foundation_column_count <> 6 then
    raise exception using
      errcode = '55000',
      message = 'Historical search foundation is unavailable.';
  end if;

  if p_query is null then
    raise exception using
      errcode = '22004',
      message = 'Search query is required.';
  end if;

  if char_length(p_query) > 512 then
    raise exception using
      errcode = '22023',
      message = 'Search query exceeds 512 characters.';
  end if;

  if p_page_size is null or p_page_size < 1 or p_page_size > 50 then
    raise exception using
      errcode = '22023',
      message = 'Page size must be between 1 and 50 purchases.';
  end if;

  if p_cursor is not null then
    if jsonb_typeof(p_cursor) <> 'object' then
      raise exception using
        errcode = '22023',
        message = 'Search cursor must be an object.';
    end if;

    select count(*) into v_cursor_key_count
      from jsonb_object_keys(p_cursor);

    if v_cursor_key_count <> 5
       or not p_cursor ?& array[
         'occurredOn',
         'representativeCreatedAt',
         'representativeExpenseId',
         'kind',
         'groupId'
       ]
       or jsonb_typeof(p_cursor -> 'occurredOn') <> 'string'
       or jsonb_typeof(p_cursor -> 'representativeCreatedAt') <> 'string'
       or jsonb_typeof(p_cursor -> 'representativeExpenseId') <> 'string'
       or jsonb_typeof(p_cursor -> 'kind') <> 'string'
       or jsonb_typeof(p_cursor -> 'groupId') <> 'string'
       or p_cursor ->> 'kind' not in ('receipt', 'expense') then
      raise exception using
        errcode = '22023',
        message = 'Search cursor is incomplete or malformed.';
    end if;

    begin
      v_cursor_date := (p_cursor ->> 'occurredOn')::date;
      v_cursor_created_at :=
        (p_cursor ->> 'representativeCreatedAt')::timestamptz;
      v_cursor_expense_id :=
        (p_cursor ->> 'representativeExpenseId')::uuid;
      v_cursor_kind := p_cursor ->> 'kind';
      v_cursor_group_id := (p_cursor ->> 'groupId')::uuid;
    exception
      when invalid_text_representation
        or invalid_datetime_format
        or datetime_field_overflow then
        raise exception using
          errcode = '22023',
          message = 'Search cursor contains invalid values.';
    end;
  end if;

  -- Normalize the query exactly once. Empty, whitespace-only and
  -- punctuation-only inputs are honest empty results and never scan history.
  v_normalized_query := public.search_normalize_v1(p_query);
  if v_normalized_query = '' then
    return jsonb_build_object(
      'purchases', '[]'::jsonb,
      'purchaseCount', 0,
      'expenseCount', 0,
      'matchingExpenseCount', 0,
      'hasMore', false,
      'nextCursor', null
    );
  end if;

  v_tokens := string_to_array(v_normalized_query, ' ');
  if cardinality(v_tokens) > 16 then
    raise exception using
      errcode = '22023',
      message = 'Search query exceeds 16 normalized tokens.';
  end if;

  with matched_expenses as (
    select
      e.id,
      e.occurred_on,
      e.receipt_id,
      e.created_at
    from public.expenses e
    left join public.merchants m
      on m.id = e.merchant_id
     and m.user_id = v_user_id
    left join public.receipts r
      on r.id = e.receipt_id
     and r.user_id = v_user_id
    left join public.categories c
      on c.id = e.category_id
     and (c.user_id = v_user_id or c.user_id is null)
    where e.user_id = v_user_id
      and not exists (
        select 1
        from unnest(v_tokens) as query_token(token)
        where strpos(
          concat_ws(
            ' ',
            nullif(e.description_norm, ''),
            nullif(e.raw_name_norm, ''),
            nullif(m.name_norm, ''),
            nullif(r.merchant_label_norm, ''),
            nullif(c.name_norm, ''),
            nullif(e.note_norm, '')
          ),
          query_token.token
        ) = 0
      )
  ),
  matched_groups as (
    select
      matched.occurred_on,
      case
        when matched.receipt_id is null then 'expense'
        else 'receipt'
      end as kind,
      coalesce(matched.receipt_id, matched.id) as group_id,
      array_agg(
        matched.id
        order by matched.created_at desc, matched.id desc
      ) as matching_expense_ids
    from matched_expenses matched
    group by
      matched.occurred_on,
      case
        when matched.receipt_id is null then 'expense'
        else 'receipt'
      end,
      coalesce(matched.receipt_id, matched.id)
  ),
  ranked_groups as (
    select
      matched_groups.occurred_on,
      matched_groups.kind,
      matched_groups.group_id,
      matched_groups.matching_expense_ids,
      representative.created_at as representative_created_at,
      representative.id as representative_expense_id
    from matched_groups
    cross join lateral (
      select grouped.created_at, grouped.id
      from public.expenses grouped
      where grouped.user_id = v_user_id
        and grouped.occurred_on = matched_groups.occurred_on
        and (
          (
            matched_groups.kind = 'receipt'
            and grouped.receipt_id = matched_groups.group_id
          )
          or (
            matched_groups.kind = 'expense'
            and grouped.receipt_id is null
            and grouped.id = matched_groups.group_id
          )
        )
      order by grouped.created_at desc, grouped.id desc
      limit 1
    ) representative
  ),
  candidate_groups as (
    select ranked_groups.*
    from ranked_groups
    where p_cursor is null
       or (
         ranked_groups.occurred_on,
         ranked_groups.representative_created_at,
         ranked_groups.representative_expense_id
       ) < (
         v_cursor_date,
         v_cursor_created_at,
         v_cursor_expense_id
       )
    order by
      ranked_groups.occurred_on desc,
      ranked_groups.representative_created_at desc,
      ranked_groups.representative_expense_id desc
    limit p_page_size + 1
  ),
  page_groups as (
    select candidate_groups.*
    from candidate_groups
    order by
      candidate_groups.occurred_on desc,
      candidate_groups.representative_created_at desc,
      candidate_groups.representative_expense_id desc
    limit p_page_size
  ),
  hydrated_expenses as (
    select
      page_groups.occurred_on,
      page_groups.kind,
      page_groups.group_id,
      page_groups.matching_expense_ids,
      page_groups.representative_created_at,
      page_groups.representative_expense_id,
      e.created_at as expense_created_at,
      e.id as expense_id,
      jsonb_build_object(
        'id', e.id,
        'receipt_id', e.receipt_id,
        'occurred_on', e.occurred_on,
        'description', e.description,
        'raw_name', e.raw_name,
        'category_id', e.category_id,
        'merchant_id', e.merchant_id,
        'original_amount', e.original_amount,
        'original_currency', e.original_currency,
        'amount_rsd', e.amount_rsd,
        'amount_usd', e.amount_usd,
        'amount_eur', e.amount_eur,
        'fx_rate_date', e.fx_rate_date,
        'note', e.note,
        'created_at', e.created_at,
        'category', case
          when c.id is null then null
          else jsonb_build_object(
            'emoji', c.emoji,
            'name', c.name,
            'slug', c.slug
          )
        end,
        'merchant', case
          when m.id is null then null
          else jsonb_build_object('name', m.name)
        end,
        'receipt', case
          when r.id is null then null
          else jsonb_build_object('merchant_label', r.merchant_label)
        end
      ) as expense
    from page_groups
    join public.expenses e
      on e.user_id = v_user_id
     and e.occurred_on = page_groups.occurred_on
     and (
       (
         page_groups.kind = 'receipt'
         and e.receipt_id = page_groups.group_id
       )
       or (
         page_groups.kind = 'expense'
         and e.receipt_id is null
         and e.id = page_groups.group_id
       )
     )
    left join public.merchants m
      on m.id = e.merchant_id
     and m.user_id = v_user_id
    left join public.receipts r
      on r.id = e.receipt_id
     and r.user_id = v_user_id
    left join public.categories c
      on c.id = e.category_id
     and (c.user_id = v_user_id or c.user_id is null)
  ),
  purchase_payloads as (
    select
      hydrated_expenses.occurred_on,
      hydrated_expenses.kind,
      hydrated_expenses.group_id,
      hydrated_expenses.matching_expense_ids,
      hydrated_expenses.representative_created_at,
      hydrated_expenses.representative_expense_id,
      jsonb_agg(
        hydrated_expenses.expense
        order by
          hydrated_expenses.expense_created_at desc,
          hydrated_expenses.expense_id desc
      ) as expenses
    from hydrated_expenses
    group by
      hydrated_expenses.occurred_on,
      hydrated_expenses.kind,
      hydrated_expenses.group_id,
      hydrated_expenses.matching_expense_ids,
      hydrated_expenses.representative_created_at,
      hydrated_expenses.representative_expense_id
  ),
  response_parts as (
    select
      coalesce(
        jsonb_agg(
          jsonb_build_object(
            'kind', purchase_payloads.kind,
            'groupId', purchase_payloads.group_id,
            'occurredOn', purchase_payloads.occurred_on,
            'representativeCreatedAt',
              purchase_payloads.representative_created_at,
            'representativeExpenseId',
              purchase_payloads.representative_expense_id,
            'matchingExpenseIds',
              to_jsonb(purchase_payloads.matching_expense_ids),
            'expenses', purchase_payloads.expenses
          )
          order by
            purchase_payloads.occurred_on desc,
            purchase_payloads.representative_created_at desc,
            purchase_payloads.representative_expense_id desc
        ),
        '[]'::jsonb
      ) as purchases,
      count(*)::integer as purchase_count,
      coalesce(sum(jsonb_array_length(purchase_payloads.expenses)), 0)::integer
        as expense_count,
      coalesce(sum(cardinality(purchase_payloads.matching_expense_ids)), 0)::integer
        as matching_expense_count
    from purchase_payloads
  ),
  page_state as (
    select
      (select count(*) > p_page_size from candidate_groups) as has_more,
      (
        select jsonb_build_object(
          'occurredOn', last_group.occurred_on,
          'representativeCreatedAt', last_group.representative_created_at,
          'representativeExpenseId', last_group.representative_expense_id,
          'kind', last_group.kind,
          'groupId', last_group.group_id
        )
        from page_groups last_group
        order by
          last_group.occurred_on asc,
          last_group.representative_created_at asc,
          last_group.representative_expense_id asc
        limit 1
      ) as last_cursor
  )
  select jsonb_build_object(
    'purchases', response_parts.purchases,
    'purchaseCount', response_parts.purchase_count,
    'expenseCount', response_parts.expense_count,
    'matchingExpenseCount', response_parts.matching_expense_count,
    'hasMore', page_state.has_more,
    'nextCursor', case
      when page_state.has_more then page_state.last_cursor
      else null
    end
  )
  into v_result
  from response_parts
  cross join page_state;

  v_expense_count := (v_result ->> 'expenseCount')::integer;
  if v_expense_count > 5000 then
    raise exception using
      errcode = '54000',
      message = 'Search response exceeds 5000 complete expense rows.';
  end if;

  if octet_length(convert_to(v_result::text, 'UTF8')) > 8 * 1024 * 1024 then
    raise exception using
      errcode = '54000',
      message = 'Search response exceeds 8 MiB.';
  end if;

  return v_result;
end
$search_purchases_v1$;

-- Supabase-style explicit default grants can survive a PUBLIC revoke. Remove
-- every unintended application role explicitly, then add back only the role
-- that invokes this read API. The normalizer stays executable by its two
-- required writer roles; anon is removed because it is not a writer.
revoke execute on function public.search_normalize_v1(text) from anon;

revoke all on function public.search_purchases_v1(text, integer, jsonb)
  from public;
revoke all on function public.search_purchases_v1(text, integer, jsonb)
  from anon;
revoke all on function public.search_purchases_v1(text, integer, jsonb)
  from service_role;
grant execute on function public.search_purchases_v1(text, integer, jsonb)
  to authenticated;

comment on function public.search_purchases_v1(text, integer, jsonb) is
  'Read-only historical lexical search. Returns complete day-qualified purchase groups in deterministic keyset order. Query: max 512 characters / 16 normalized tokens. Page: 1..50 purchases. Response: max 5000 expenses / 8 MiB. No snapshot guarantee across calls.';
