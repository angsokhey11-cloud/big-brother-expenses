create table private.bb_expense_retired_requests(request_id uuid primary key,expense_id text not null,fingerprint text not null,retired_at timestamptz not null default now());
revoke all on private.bb_expense_retired_requests from public,anon,authenticated;
-- Preserve idempotency after a salesman deduction is removed by an admin correction.
do $$ declare s text; begin
 select pg_get_functiondef('public.bb_expense_create(jsonb)'::regprocedure) into s;
 if position('select * into v_existing from private.bb_salesman_expense_deductions' in s)=0 then raise exception 'Expense create changed';end if;
 execute replace(s,'select * into v_existing from private.bb_salesman_expense_deductions','if exists(select from private.bb_expense_retired_requests where request_id=v_request) then raise exception ''This expense request was corrected; refresh before retrying''; end if; select * into v_existing from private.bb_salesman_expense_deductions');
end $$;

create function public.bb_expense_editor(p jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare e public.expenses%rowtype; d private.bb_salesman_expense_deductions%rowtype; cat public.expense_categories%rowtype; payee public.expense_payees%rowtype;
 op text:=p->>'op'; id text:=p->>'id'; x jsonb:=p->'fields'; old_state jsonb; new_state jsonb; result jsonb; reason text; blocked text;
 day date; due date; cur text; rate numeric; amt numeric; paid numeric; st text; meth text; descr text; staff text; loc text; ref text; v_note text; redo uuid:=gen_random_uuid(); r record; cash jsonb; d_old jsonb; payments jsonb; correction jsonb;
 src constant text:='Salesman Daily Sale Cash Collection';
begin
 if auth.uid() is null or public.bb_is_active_user() is not true or public.bb_is_admin() is not true then raise exception 'Active admin required';end if;
 select * into d from private.bb_salesman_expense_deductions where expense_id=id for update;
 select * into e from public.expenses where expense_id=id for update;
 if not found then raise exception 'Expense missing';end if;
 old_state:=public.bb_expense_json(id);
 d_old:=case when d.expense_id is not null then to_jsonb(d) else null end;
 select coalesce(jsonb_agg(to_jsonb(pp) order by pp.payment_date,pp.payment_id),'[]') into payments from public.expense_payments pp where pp.expense_id=id;
 select coalesce(jsonb_agg(z),'[]') into cash from (select currency,sum(case when entry_type='OUT' then amount else -amount end) amount,sum(case when entry_type='OUT' then amount_usd else -amount_usd end) usd from public.daily_cash_ledger where expense_id=id or (reference_type='EXPENSE' and reference_id=id) group by currency) z;
 if d.status in ('CLAIMED','USED') or exists(select from private.bb_salesman_expense_close_snapshots s join public.daily_cash_closes c using(close_id) where s.expense_id=id and upper(c.status) not in ('REJECTED','CANCELLED','CANCELED')) then blocked:='Expense is linked to a submitted or approved cash collection. Correct the collection first.';
 elsif e.payment_method='Inventory' or exists(select from public.stock_damage_inventory_writeoffs where expense_id=id) or exists(select from public.staff_batch_earning_reviews where id in (sale_incentive_expense_id,driver_allowance_expense_id)) or exists(select from public.staff_payment_earnings where expense_id=id) or exists(select from public.staff_payment_requests where expense_id=id) or exists(select from public.staff_salary_advance_requests where id in (expense_id,legacy_expense_id)) then blocked:='Source-generated expense. Correct the originating stock or staff transaction.';
 elsif jsonb_array_length(payments)>0 then blocked:='Expense has posted payable payments. Correct those payments through the source workflow first.';
 elsif e.status not in ('PAID','UNPAID') or (e.status='PAID' and (e.paid_amount<>e.amount or e.balance<>0)) or (e.status='UNPAID' and (e.paid_amount<>0 or e.balance<>e.amount)) then blocked:='Expense payment totals require reconciliation first.';
 elsif lower(coalesce(e.payment_method,''))='cash' and e.status='PAID' and not exists(select from jsonb_array_elements(cash) t where t->>'currency'=e.currency and (t->>'amount')::numeric=e.amount) then blocked:='Original cash posting is missing or inconsistent. Reconcile it before editing.';
 end if;
 if op='get' then
 return jsonb_build_object('expense',old_state,'deduction',d_old,'cash',cash,'blocked',blocked,'payments',payments,
 'categories',(select coalesce(jsonb_agg(jsonb_build_object('id',expense_category_id,'name',category_name,'type',expense_type) order by sort_order,category_name),'[]') from public.expense_categories where active),
 'payees',(select coalesce(jsonb_agg(jsonb_build_object('id',payee_id,'name',payee_name) order by payee_name),'[]') from public.expense_payees where active),
 'locations',(select coalesce(jsonb_agg(jsonb_build_object('code',l.location_code,'name',l.location_name,'staff',l.salesperson_staff_id,'salesman',coalesce(s.staff_name,l.salesperson_name)) order by l.location_name),'[]') from public.locations l left join public.staff s on s.staff_id=l.salesperson_staff_id where l.active and l.salesperson_staff_id is not null),
 'history',(select coalesce(jsonb_agg(jsonb_build_object('at',occurred_at,'by',actor_name,'reason',h.reason,'before',before_state,'after',after_state) order by occurred_at desc),'[]') from public.bb_audit_log h where record_id=id and action='EXPENSE_CORRECTION'));
 end if;
 if op not in ('preview','save') or op is null then raise exception 'Unknown editor action';end if;
 if blocked is not null then raise exception '%',blocked;end if;
 if p->'expected' is distinct from old_state then raise exception 'Expense changed. Reopen the editor';end if;
 day:=(x->>'expenseDate')::date; due:=nullif(x->>'dueDate','')::date; cur:=x->>'currency'; rate:=(x->>'exchangeRate')::numeric; amt:=(x->>'amount')::numeric; st:=x->>'status'; meth:=nullif(trim(x->>'paymentMethod'),''); descr:=nullif(trim(x->>'description'),''); ref:=nullif(trim(x->>'referenceNo'),''); v_note:=nullif(trim(x->>'note'),''); staff:=x->>'staff';loc:=x->>'location';reason:=nullif(trim(p->>'reason'),'');
 if day is null or day>(now() at time zone 'Asia/Phnom_Penh')::date or day<'2000-01-01' or cur is null or cur not in ('USD','KHR') or rate is null or rate<=0 or rate>=1e9 or amt is null or amt<=0 or amt>=1e12 or amt<>round(amt,case when cur='USD' then 2 else 0 end) or descr is null or st is null or st not in ('PAID','UNPAID') then raise exception 'Check date, currency, rate, amount, description and status';end if;
 if cur='USD' then rate:=1;end if;
 if st='UNPAID' then meth:=null; if due is null then raise exception 'Due date required';end if;
 else due:=null; if meth is null or meth not in ('Cash','ABA','Bank Transfer','Card','Other',src) then raise exception 'Select payment source';end if;end if;
 if meth=src and not exists(select from public.locations where location_code=loc and active and salesperson_staff_id=staff) then raise exception 'Select an active salesman location';end if;
 select * into cat from public.expense_categories where expense_category_id=x->>'categoryId' and active and expense_type=x->>'expenseType';
 if not found then raise exception 'Select a valid category for the expense type';end if;
 select * into payee from public.expense_payees where payee_id=x->>'payeeId' and active;
 if not found then raise exception 'Select an active payee';end if;
 paid:=case when st='PAID' then amt else 0 end;
 new_state:=old_state||jsonb_build_object('expenseDate',day,'expenseType',cat.expense_type,'category',cat.category_name,'payeeId',payee.payee_id,'payee',payee.payee_name,'description',descr,'currency',cur,'exchangeRate',rate,'amount',amt,'amountUSD',case when cur='USD' then amt else amt/rate end,'status',st,'paymentMethod',coalesce(meth,''),'referenceNo',coalesce(ref,''),'note',coalesce(v_note,''),'dueDate',coalesce(due::text,''),'paidAmount',paid,'balance',amt-paid);
 correction:=jsonb_build_object('before',old_state,'after',new_state,'cashBefore',cash,'oldDeduction',d_old,'newDeduction',case when meth=src then jsonb_build_object('location',loc,'staff',staff,'currency',cur,'amount',amt) else null end);
 if op='preview' then return correction; end if;
 if p->'preview' is distinct from correction or reason is null then raise exception 'Review the current correction and enter a reason';end if;
 perform pg_advisory_xact_lock(hashtext('BIG_BROTHER_DAILY_CASH_BALANCE'));
 -- Append offset entries, retain original payment evidence and reapply the corrected cash expense.
 for r in select value from jsonb_array_elements(cash) loop
 if (r.value->>'amount')::numeric<0 or (r.value->>'usd')::numeric<0 then raise exception 'Cash ledger requires reconciliation';end if;
 if (r.value->>'amount')::numeric>0 then
 insert into public.daily_cash_ledger(daily_cash_entry_id,entry_at,entry_type,source,reference_type,reference_id,currency,amount,exchange_rate,amount_usd,expense_id,note,created_by_user_id,created_by_name_snapshot)
 values(public.bb_next_prefixed_id('public.daily_cash_ledger'::regclass,'daily_cash_entry_id','DCL',6),now(),'IN','EXPENSE','EXPENSE_CORRECTION_REVERSAL',redo::text,r.value->>'currency',(r.value->>'amount')::numeric,case when (r.value->>'usd')::numeric>0 then (r.value->>'amount')::numeric/(r.value->>'usd')::numeric else 1 end,(r.value->>'usd')::numeric,id,'Reverse prior expense cash posting: '||reason,auth.uid(),public.bb_actor_name());
 end if;
 end loop;
 if meth='Cash' then perform public.bb_daily_cash_spend_internal(cur,amt,rate,'EXPENSE_CORRECTION',redo::text,id,null,null,'Corrected cash expense: '||descr);end if;
 if d.expense_id is not null then
 insert into private.bb_expense_retired_requests(request_id,expense_id,fingerprint) values(d.request_id,id,d.fingerprint) on conflict do nothing;
 delete from private.bb_salesman_expense_deductions where expense_id=id;
 end if;
 update public.expenses set expense_date=day,expense_type=cat.expense_type,expense_category_id=cat.expense_category_id,category_name_snapshot=cat.category_name,payee_id=payee.payee_id,payee_name_snapshot=payee.payee_name,description=descr,currency=cur,exchange_rate=rate,amount=amt,amount_usd=case when cur='USD' then amt else amt/rate end,status=st,paid_amount=paid,balance=amt-paid,payment_method=meth,reference_no=ref,note=v_note,due_date=due where expense_id=id;
 if meth=src then
 insert into private.bb_salesman_expense_deductions(expense_id,request_id,fingerprint,salesman_staff_id,location_code,expense_date,currency,amount,description,created_by)
 values(id,redo,md5(x::text),staff,loc,day,cur,amt,descr,auth.uid());
 end if;
 result:=public.bb_expense_json(id);
 insert into public.bb_audit_log(actor_user_id,actor_staff_id,actor_name,module,action,record_type,record_id,reference_no,reason,before_state,after_state,metadata)
 values(auth.uid(),public.bb_actor_staff_id(),public.bb_actor_name(),'expenses','EXPENSE_CORRECTION','expenses',id,id,reason,old_state,result,correction||jsonb_build_object('correctionId',redo));
 return jsonb_build_object('success',true,'expense',result);
end $$;
revoke execute on function public.bb_expense_editor(jsonb) from public,anon;
grant execute on function public.bb_expense_editor(jsonb) to authenticated;
