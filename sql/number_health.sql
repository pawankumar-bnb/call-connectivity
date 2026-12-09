-- number_health.sql — one row per caller number: is it reaching customers right now, and are customers
-- still picking up?
--
-- Sources (Metabase database 4, Postgres; all timestamps IST)
--   IS team  public.exotel_legs_details, customer leg only (origin = 'outbound-dial': the leg where the
--            ExoPhone is the caller ID the customer sees). Exotel writes these statuses on it:
--              completed  customer answered            no-answer  rang out, nobody picked up
--              busy       customer rejected / busy     failed     the network could not deliver the call
--              canceled   our agent hung up before the customer answered (left out of every rate)
--   AI team  public.ai_call_details, outbound calls placed by the AI agents (ElevenLabs) from their own
--            caller numbers (caller_no). Their results are mapped onto the same five statuses:
--              Completed with talk time → completed     SIP 480 / 408 → no-answer     SIP 486 → busy
--              Pending → canceled                       any other provider rejection (404, 403, 5xx) → failed
--
-- Two rates, kept apart so a broken line is not mistaken for a spam label:
--   failure rate  failed / all decided dials                       → connectivity checks
--   answer rate   answered / calls that actually rang              → spam checks
--                 (rang = completed + no-answer + busy)
--
-- Checks
--   Connectivity  today and the last hour vs the same number's normal for the same hours over the previous
--                 7 days; plus numbers failing most of their calls all week.
--   Spam risk     customers answering a number less over days: last 3 days vs days 4-28, last 7 days vs
--                 days 8-28, today vs normal, last 7 days vs the rest of the same team.
-- Team comparisons leave the number itself out. A number with too little history is compared with its
-- team instead of itself. Every threshold is in cfg.

with cfg as (
  select now() at time zone 'Asia/Kolkata'                    as now_ist,
         date_trunc('day', now() at time zone 'Asia/Kolkata') as today,
         15   as min_day,          -- decided dials today before today's rate checks apply
         12   as min_rang_day,     -- calls that rang today before today's answer-rate check applies
         8    as min_hour,         -- decided dials in the last hour before the hourly outage check applies
         8    as down_streak,      -- failed dials in a row, the latest < 30 min ago           => DOWN
         5    as down_callees,     --   ... spanning at least this many different customers
         0.80 as down_hour_fail,   -- share of last-hour dials that failed                     => DOWN
         30   as min_week_fail,    -- decided dials in 7 days before the chronic-failure check applies
         0.50 as chronic_fail,     -- 7-day failure rate at or above this ...                  => CONNECTIVITY
         0.25 as chronic_margin,   --   ... and this far above the rest of the team
         30   as min_3d,           -- calls that rang in 3 days before the 3-day check applies
         50   as min_7d,           -- calls that rang in 7 days before the 7-day checks apply
         0.75 as spam_ratio,       -- answer rate at or below this share of its normal          => SPAM RISK
         0.65 as spam_team_ratio,  -- 7-day answer rate at or below this share of the team's    => SPAM RISK
         15   as spam_streak,      -- calls that rang in a row, none answered                   => SPAM RISK
         0.85 as watch_ratio,      -- milder drop                                               => WATCH
         0.80 as watch_team_ratio,
         10   as watch_streak,
         50   as min_base          -- baseline calls needed to trust a number's own normal
),

-- Exotel accounts, largest first: the main account is labelled 'Exotel', any other 'Exotel · 2nd account'.
acct as (
  select l.account_sid, row_number() over (order by count(distinct l.exo_phone) desc) as rk
  from exotel_legs_details l, cfg
  where l.origin = 'outbound-dial' and l.start_time >= to_char(cfg.today - interval '7 days', 'YYYY-MM-DD')
  group by l.account_sid
),

legs as (
  select l.exo_phone                     as num,
         'IS'                            as team,
         case when a.rk = 1 then 'Exotel' else 'Exotel · 2nd account' end as source,
         l.status,
         coalesce(l.on_call_duration, 0) as dur,
         l.phone_number                  as callee,   -- only counted, never returned
         l.start_time::timestamp         as ts,
         extract(epoch from (nullif(l.end_time, '')::timestamp
                           - nullif(l.date_created, '')::timestamp)) as ring_s
  from exotel_legs_details l
  left join acct a on a.account_sid = l.account_sid
  cross join cfg
  where l.origin = 'outbound-dial'
    and l.start_time >= to_char(cfg.today - interval '28 days', 'YYYY-MM-DD')
    and coalesce(l.exo_phone, '') <> ''
  union all
  select c.caller_no,
         'AI',
         coalesce(initcap(c.service_provider_key), 'AI agent'),
         case when c.outcome = 'Pending'                                   then 'canceled'
              when c.outcome = 'Completed' and coalesce(c.call_duration, 0) > 0 then 'completed'
              when c.error_msg like '%486%'                                then 'busy'
              when c.error_msg like '%480%' or c.error_msg like '%408%'
                or c.outcome = 'Completed'                                 then 'no-answer'
              else 'failed' end,
         coalesce(c.call_duration, 0)::int,
         c.to_number,
         c.call_start_time,
         case when c.outcome = 'Completed' then null else 0 end   -- provider rejections are instant
  from ai_call_details c, cfg
  where c.call_direction = 'OUTBOUND'
    and c.call_start_time >= cfg.today - interval '28 days'
    and coalesce(c.caller_no, '') <> ''
),

w as (
  select legs.*,
         status <> 'canceled'                                  as dec,   -- a "decided" dial
         status in ('completed', 'no-answer', 'busy')          as rang,  -- reached the customer's phone
         status = 'completed'                                  as ans,
         ts >= cfg.today                                       as t,     -- today so far
         ts >= cfg.now_ist - interval '60 minutes'             as h,     -- last hour
         ts >= cfg.now_ist - interval '24 hours'               as d24,   -- streak window
         ts >= cfg.today - interval '7 days' and ts < cfg.today
           and ts::time <= cfg.now_ist::time                   as b,     -- same hours, previous 7 days
         ts >= cfg.now_ist - interval '3 days'                 as r3,    -- rolling 3 days
         ts <  cfg.now_ist - interval '3 days'                 as pr,    -- days 4-28
         ts >= cfg.now_ist - interval '7 days'                 as wk,    -- rolling 7 days
         ts <  cfg.now_ist - interval '7 days'                 as p8     -- days 8-28
  from legs, cfg
),

agg as (
  select num, max(team) as team, max(source) as source,
    count(*) filter (where t and dec)                                as d_t,
    count(*) filter (where t and rang)                               as r_t,
    count(*) filter (where t and ans)                                as a_t,
    count(*) filter (where t and status = 'failed')                  as f_t,
    count(*) filter (where t and status = 'failed' and ring_s <= 5)  as ff_t,
    count(*) filter (where t and status = 'busy')                    as b_t,
    count(*) filter (where t and status = 'no-answer')               as na_t,
    count(*) filter (where t and status = 'canceled')                as c_t,
    count(*) filter (where t and ans and dur <= 10)                  as s_t,
    coalesce(sum(dur) filter (where t), 0)                           as talk_t,
    count(*) filter (where h and dec)                                as d_h,
    count(*) filter (where h and ans)                                as a_h,
    count(*) filter (where h and status = 'failed')                  as f_h,
    count(*) filter (where b and dec)                                as d_b,
    count(*) filter (where b and rang)                               as r_b,
    count(*) filter (where b and ans)                                as a_b,
    count(*) filter (where b and status = 'failed')                  as f_b,
    count(*) filter (where b and status = 'failed' and ring_s <= 5)  as ff_b,
    count(*) filter (where b and status = 'busy')                    as b_b,
    count(*) filter (where r3 and dec)                               as d_3,
    count(*) filter (where r3 and rang)                              as r_3,
    count(*) filter (where r3 and ans)                               as a_3,
    count(*) filter (where pr and rang)                              as r_p,
    count(*) filter (where pr and ans)                               as a_p,
    count(*) filter (where wk and dec)                               as d_w,
    count(*) filter (where wk and rang)                              as r_w,
    count(*) filter (where wk and ans)                               as a_w,
    count(*) filter (where wk and status = 'failed')                 as f_w,
    count(*) filter (where p8 and rang)                              as r_8,
    count(*) filter (where p8 and ans)                               as a_8,
    max(ts)                                                          as last_dial,
    max(ts) filter (where ans)                                       as last_answer
  from w
  group by num
),

-- Streaks over the last 24 hours, newest dial first. A failure streak only counts as an outage when it
-- spans several different customers (one switched-off phone redialled ten times is not an outage).
seq_fail as (
  select num, status, callee, row_number() over (partition by num order by ts desc) as rn
  from w where d24 and dec
),
fail_run as (
  select num, coalesce(min(rn) filter (where status <> 'failed') - 1, count(*)) as fail_streak
  from seq_fail group by num
),
seq_rang as (
  select num, status, row_number() over (partition by num order by ts desc) as rn
  from w where d24 and rang
),
streaks as (
  select coalesce(f.num, r.num)        as num,
         coalesce(f.fail_streak, 0)    as fail_streak,
         coalesce(f.streak_callees, 0) as streak_callees,
         coalesce(r.rang_streak, 0)    as rang_streak
  from (select s.num, fr.fail_streak,
               count(distinct s.callee) filter (where s.rn <= fr.fail_streak) as streak_callees
        from seq_fail s join fail_run fr using (num)
        group by s.num, fr.fail_streak) f
  full join
       (select num, coalesce(min(rn) filter (where status = 'completed') - 1, count(*)) as rang_streak
        from seq_rang group by num) r
    on r.num = f.num
),

team as (
  select team,
         sum(d_t) as d_t, sum(r_t) as r_t, sum(a_t) as a_t,
         sum(d_b) as d_b, sum(r_b) as r_b, sum(a_b) as a_b, sum(f_b) as f_b, sum(ff_b) as ff_b, sum(b_b) as b_b,
         sum(r_p) as r_p, sum(a_p) as a_p,
         sum(d_w) as d_w, sum(r_w) as r_w, sum(a_w) as a_w, sum(f_w) as f_w
  from agg group by team
),

r as (
  select a.*,
         coalesce(s.fail_streak, 0)    as fail_streak,
         coalesce(s.streak_callees, 0) as streak_callees,
         coalesce(s.rang_streak, 0)    as rang_streak,
         a.r_b >= cfg.min_base         as own_normal,
         -- the number's normal for today's hours (or its team's, when it has too little history)
         case when a.r_b >= cfg.min_base then a.a_b::numeric  / a.r_b else tm.a_b::numeric  / nullif(tm.r_b, 0) end as p0,
         case when a.d_b >= cfg.min_base then a.f_b::numeric  / a.d_b else tm.f_b::numeric  / nullif(tm.d_b, 0) end as q0,
         case when a.d_b >= cfg.min_base then a.ff_b::numeric / a.d_b else tm.ff_b::numeric / nullif(tm.d_b, 0) end as ff0,
         case when a.d_b >= cfg.min_base then a.b_b::numeric  / a.d_b else tm.b_b::numeric  / nullif(tm.d_b, 0) end as b0,
         -- the number's longer-run normals
         case when a.r_p >= cfg.min_base then a.a_p::numeric / a.r_p else tm.a_p::numeric / nullif(tm.r_p, 0) end as pp,
         case when a.r_8 >= cfg.min_base then a.a_8::numeric / a.r_8 end                                        as p8n,
         a.a_t::numeric  / nullif(a.r_t, 0)  as p_t,
         a.f_t::numeric  / nullif(a.d_t, 0)  as q_t,
         a.ff_t::numeric / nullif(a.d_t, 0)  as ff_rate,
         a.b_t::numeric  / nullif(a.d_t, 0)  as b_rate,
         a.a_3::numeric  / nullif(a.r_3, 0)  as p_3,
         a.a_w::numeric  / nullif(a.r_w, 0)  as p_w,
         a.f_w::numeric  / nullif(a.d_w, 0)  as q_w,
         tm.a_t::numeric / nullif(tm.r_t, 0) as p_team_today,
         -- the rest of the team over the last 7 days (this number left out)
         (tm.a_w - a.a_w)::numeric / nullif(tm.r_w - a.r_w, 0) as p_team_w,
         (tm.f_w - a.f_w)::numeric / nullif(tm.d_w - a.d_w, 0) as q_team_w
  from agg a
  left join streaks s using (num)
  join team tm on tm.team = a.team
  cross join cfg
),

z as (
  select r.*,
         (p_t - p0)       / nullif(sqrt(p0 * (1 - p0) / nullif(r_t, 0)), 0)                   as z_ans,
         (q_t - q0)       / nullif(sqrt(q0 * (1 - q0) / nullif(d_t, 0)), 0)                   as z_fail,
         (p_3 - pp)       / nullif(sqrt(pp * (1 - pp) / nullif(r_3, 0)), 0)                   as z_3d,
         (p_w - p8n)      / nullif(sqrt(p8n * (1 - p8n) / nullif(r_w, 0)), 0)                 as z_7d,
         (p_w - p_team_w) / nullif(sqrt(p_team_w * (1 - p_team_w) / nullif(r_w, 0)), 0)       as z_fleet,
         p_t / nullif(p0, 0)       as ratio_today,
         p_3 / nullif(pp, 0)       as ratio_3d,
         p_w / nullif(p8n, 0)      as ratio_7d,
         p_w / nullif(p_team_w, 0) as ratio_fleet
  from r
),

f as (
  select z.*, cfg.min_day,
    -- connectivity
    coalesce(fail_streak >= cfg.down_streak and streak_callees >= cfg.down_callees
             and last_dial >= cfg.now_ist - interval '30 minutes', false)                                  as x_down_streak,
    coalesce(d_h >= cfg.min_hour and f_h >= cfg.down_hour_fail * d_h, false)                               as x_down_hour,
    coalesce(d_t >= cfg.min_day and q_t >= greatest(2 * q0, q0 + 0.15) and z_fail >= 3, false)             as x_fail_spike,
    coalesce(d_t >= cfg.min_day and ff_t >= 5 and ff_rate >= greatest(3 * ff0, 0.20), false)               as x_fastfail,
    coalesce(d_w >= cfg.min_week_fail and q_w >= cfg.chronic_fail
             and q_w >= coalesce(q_team_w, 0) + cfg.chronic_margin, false)                                 as x_chronic_fail,
    coalesce(d_t >= cfg.min_day and q_t >= q0 + 0.10 and z_fail >= 2, false)                               as w_fail,
    -- spam risk
    coalesce(r_3 >= cfg.min_3d and ratio_3d <= cfg.spam_ratio and z_3d <= -2, false)                       as x_3d_drop,
    coalesce(r_w >= cfg.min_7d and ratio_7d <= cfg.spam_ratio and z_7d <= -2, false)                       as x_7d_drop,
    coalesce(r_t >= cfg.min_rang_day and ratio_today <= cfg.spam_ratio - 0.15 and z_ans <= -2, false)      as x_today_drop,
    coalesce(r_w >= cfg.min_7d and ratio_fleet <= cfg.spam_team_ratio and z_fleet <= -2.5, false)          as x_fleet_low,
    coalesce(rang_streak >= cfg.spam_streak, false)                                                         as x_noans_streak,
    coalesce(d_t >= cfg.min_day and b_t >= 3 and b_rate >= greatest(2 * b0, 0.06), false)                  as x_busy_spike,
    coalesce(r_3 >= 20 and ratio_3d <= cfg.watch_ratio and z_3d <= -1.5, false)                            as w_3d_drop,
    coalesce(r_w >= cfg.min_7d and ratio_7d <= cfg.watch_ratio and z_7d <= -1.5, false)                    as w_7d_drop,
    coalesce(r_t >= cfg.min_rang_day and ratio_today <= cfg.watch_ratio - 0.10 and z_ans <= -1.5, false)   as w_today_drop,
    coalesce(r_w >= cfg.min_7d and ratio_fleet <= cfg.watch_team_ratio and z_fleet <= -2, false)           as w_fleet_low,
    coalesce(rang_streak >= cfg.watch_streak, false)                                                        as w_streak
  from z, cfg
),

trend as (
  select num,
         string_agg(coalesce(d, 0) || ':' || coalesce(a, 0) || ':' || coalesce(fl, 0) || ':' || coalesce(rg, 0),
                    ',' order by day) as trend_14d
  from (
    select n.num, g.day::date as day, x.d, x.a, x.fl, x.rg
    from (select distinct num from agg) n
    cross join cfg
    cross join lateral generate_series(cfg.today - interval '13 days', cfg.today, interval '1 day') g(day)
    left join (
      select num, ts::date as day,
             count(*) filter (where status <> 'canceled')                       as d,
             count(*) filter (where status = 'completed')                       as a,
             count(*) filter (where status = 'failed')                          as fl,
             count(*) filter (where status in ('completed', 'no-answer', 'busy')) as rg
      from legs, cfg
      where ts >= cfg.today - interval '13 days'
      group by 1, 2
    ) x on x.num = n.num and x.day = g.day::date
  ) t
  group by num
),

out as (
  select f.*,
    case
      when x_down_streak or x_down_hour                                     then 'DOWN'
      when x_fail_spike or x_fastfail or x_chronic_fail                     then 'CONNECTIVITY'
      when x_3d_drop or x_7d_drop or x_today_drop or x_fleet_low
        or x_noans_streak or x_busy_spike                                   then 'SPAM_RISK'
      when d_t = 0 and d_h = 0                                              then 'IDLE'
      when w_fail or w_3d_drop or w_7d_drop or w_today_drop or w_fleet_low
        or w_streak                                                         then 'WATCH'
      when d_t < min_day                                                    then 'LOW_VOLUME'
      else 'HEALTHY'
    end as status
  from f
)

select
  o.num                                                   as exo_phone,
  o.team,
  o.source,
  o.status,
  case o.status when 'DOWN' then 1 when 'CONNECTIVITY' then 2 when 'SPAM_RISK' then 3
                when 'WATCH' then 4 when 'HEALTHY' then 5 when 'LOW_VOLUME' then 6 else 7 end as status_rank,
  concat_ws(' · ',
    case when x_down_streak  then fail_streak || ' failed dials in a row (' || streak_callees || ' customers)' end,
    case when x_down_hour    then round(100.0 * f_h / d_h) || '% of last-hour dials failed' end,
    case when x_chronic_fail then round(100 * q_w) || '% of dials failed this week (rest of team ' || round(100 * q_team_w) || '%)' end,
    case when x_fail_spike or w_fail then 'Failures ' || round(100 * q_t) || '% today (normal ' || round(100 * q0) || '%)' end,
    case when x_fastfail     then 'Instant network rejects ' || round(100 * ff_rate) || '% (normal ' || round(100 * ff0) || '%)' end,
    case when x_today_drop or w_today_drop then 'Answer rate ' || round(100 * p_t) || '% today (normal ' || round(100 * p0) || '%)' end,
    case when x_3d_drop or w_3d_drop then '3-day answer rate ' || round(100 * p_3) || '% (was ' || round(100 * pp) || '%)' end,
    case when (x_7d_drop or w_7d_drop) and not (x_3d_drop or w_3d_drop)
                             then '7-day answer rate ' || round(100 * p_w) || '% (was ' || round(100 * p8n) || '%)' end,
    case when x_fleet_low or w_fleet_low then '7-day answer rate ' || round(100 * p_w) || '% vs rest of ' || team || ' ' || round(100 * p_team_w) || '%' end,
    case when x_noans_streak or w_streak then rang_streak || ' calls rang unanswered in a row' end,
    case when x_busy_spike   then 'Rejected (busy) ' || round(100 * b_rate) || '% (normal ' || round(100 * b0) || '%)' end
  )                                                       as reasons,
  case when o.status = 'DOWN' then 0
       when d_t >= min_day then greatest(0, least(100, round(100
              * least(1.0, coalesce(p_t / nullif(p0, 0), 1))
              * least(1.0, coalesce((1 - q_t) / nullif(1 - q0, 0), 1)))))
  end                                                     as score,
  d_t  as dials_today,     r_t  as rang_today,      a_t as answered_today, f_t as failed_today,
  ff_t as fast_failed_today, b_t as busy_today,     na_t as no_answer_today, c_t as canceled_today,
  s_t  as short_answered_today, talk_t as talk_seconds_today,
  d_h  as dials_hour,      a_h  as answered_hour,   f_h as failed_hour,
  round(100 * p_t, 1)          as answer_pct_today,
  round(100 * p0, 1)           as answer_pct_normal,
  round(100 * p_team_today, 1) as answer_pct_fleet_today,
  round(100 * q_t, 1)          as fail_pct_today,
  round(100 * q0, 1)           as fail_pct_normal,
  round(100 * q_w, 1)          as fail_pct_7d,
  round(100 * q_team_w, 1)     as fail_pct_fleet_7d,
  round(100 * b_rate, 1)       as busy_pct_today,
  round(100 * p_3, 1)          as answer_pct_3d,
  round(100 * pp, 1)           as answer_pct_days4_28,
  round(100 * p_w, 1)          as answer_pct_7d,
  round(100 * p8n, 1)          as answer_pct_days8_28,
  round(100 * p_team_w, 1)     as answer_pct_fleet_7d,
  d_3 as dials_3d, r_p as dials_days4_28, d_w as dials_7d, d_b as dials_normal_window,
  r_3 as rang_3d, r_w as rang_7d,
  own_normal,
  round(z_ans, 2)   as z_today,
  round(z_fail, 2)  as z_fail,
  round(z_3d, 2)    as z_3d,
  round(z_7d, 2)    as z_7d,
  round(z_fleet, 2) as z_fleet,
  fail_streak, streak_callees, rang_streak,
  to_char(last_dial,   'YYYY-MM-DD HH24:MI:SS') as last_dial,
  to_char(last_answer, 'YYYY-MM-DD HH24:MI:SS') as last_answer,
  t.trend_14d
from out o
left join trend t using (num)
order by status_rank, score nulls last, dials_today desc
