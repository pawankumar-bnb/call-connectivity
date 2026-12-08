-- number_health.sql — one row per Exotel caller number (ExoPhone): is it reaching customers right now?
--
-- Source  public.exotel_legs_details (Metabase database 4, Postgres). Timestamps are IST text.
-- Scope   Only the customer leg (origin = 'outbound-dial'): the leg where the ExoPhone is the caller ID
--         the customer sees. Leg 1 (origin = 'outbound') rings our own agent and says nothing about how
--         carriers or customers treat the number.
-- Status values Exotel writes on that leg:
--         completed  customer answered            no-answer  rang out, nobody picked up
--         busy       customer rejected / busy     failed     the network could not deliver the call
--         canceled   our agent hung up before the customer answered (left out of every rate below)
--
-- Two families of checks:
--   Connectivity (acute)  today and the last hour, against the same number's normal for the same hours
--                         of the day over the previous 7 days.
--   Spam risk (gradual)   a number that customers start rejecting answers less over days, so the last
--                         3 days are compared with days 4-28 for the same number, and the last 7 days
--                         with the rest of the fleet.
-- When a number has too little history its normal falls back to the fleet's. Thresholds live in cfg.

with cfg as (
  select now() at time zone 'Asia/Kolkata'                    as now_ist,
         date_trunc('day', now() at time zone 'Asia/Kolkata') as today,
         15   as min_day,         -- decided dials today before today's rate checks apply
         8    as min_hour,        -- decided dials in the last hour before the hourly outage check applies
         8    as down_streak,     -- failed dials in a row, the latest < 30 min ago          => DOWN
         5    as down_callees,    --   ... spanning at least this many different customers
         0.80 as down_hour_fail,  -- share of last-hour dials that failed                    => DOWN
         40   as min_3d,          -- decided dials in the last 3 days before the 3-day check applies
         100  as min_7d,          -- decided dials in the last 7 days before the fleet check applies
         20   as spam_streak,     -- calls that rang in a row, none answered                 => SPAM RISK
         12   as watch_streak,    --                                                          => WATCH
         50   as min_base         -- baseline dials needed to trust a number's own normal
),

legs as (
  select l.exo_phone                     as num,
         l.status,
         coalesce(l.on_call_duration, 0) as dur,
         l.phone_number                  as callee,   -- only counted, never returned
         l.start_time::timestamp         as ts,
         extract(epoch from (nullif(l.end_time, '')::timestamp
                           - nullif(l.date_created, '')::timestamp)) as ring_s
  from exotel_legs_details l, cfg
  where l.origin = 'outbound-dial'
    and l.start_time >= to_char(cfg.today - interval '28 days', 'YYYY-MM-DD')
    and coalesce(l.exo_phone, '') <> ''
),

w as (
  select legs.*,
         status <> 'canceled'                                  as dec,  -- a "decided" dial
         ts >= cfg.today                                       as t,    -- today so far
         ts >= cfg.now_ist - interval '60 minutes'             as h,    -- last hour
         ts >= cfg.now_ist - interval '24 hours'               as d24,  -- streak window
         ts >= cfg.today - interval '7 days' and ts < cfg.today
           and ts::time <= cfg.now_ist::time                   as b,    -- same hours, previous 7 days
         ts >= cfg.now_ist - interval '3 days'                 as r3,   -- rolling 3 days
         ts <  cfg.now_ist - interval '3 days'                 as pr,   -- days 4-28: the number's normal
         ts >= cfg.now_ist - interval '7 days'                 as wk    -- rolling 7 days
  from legs, cfg
),

agg as (
  select num,
    count(*) filter (where t and dec)                                as d_t,
    count(*) filter (where t and status = 'completed')               as a_t,
    count(*) filter (where t and status = 'failed')                  as f_t,
    count(*) filter (where t and status = 'failed' and ring_s <= 5)  as ff_t,
    count(*) filter (where t and status = 'busy')                    as b_t,
    count(*) filter (where t and status = 'no-answer')               as na_t,
    count(*) filter (where t and status = 'canceled')                as c_t,
    count(*) filter (where t and status = 'completed' and dur <= 10) as s_t,
    coalesce(sum(dur) filter (where t), 0)                           as talk_t,
    count(*) filter (where h and dec)                                as d_h,
    count(*) filter (where h and status = 'completed')               as a_h,
    count(*) filter (where h and status = 'failed')                  as f_h,
    count(*) filter (where b and dec)                                as d_b,
    count(*) filter (where b and status = 'completed')               as a_b,
    count(*) filter (where b and status = 'failed')                  as f_b,
    count(*) filter (where b and status = 'failed' and ring_s <= 5)  as ff_b,
    count(*) filter (where b and status = 'busy')                    as b_b,
    count(*) filter (where r3 and dec)                               as d_3,
    count(*) filter (where r3 and status = 'completed')              as a_3,
    count(*) filter (where pr and dec)                               as d_p,
    count(*) filter (where pr and status = 'completed')              as a_p,
    count(*) filter (where wk and dec)                               as d_w,
    count(*) filter (where wk and status = 'completed')              as a_w,
    max(ts)                                                          as last_dial,
    max(ts) filter (where status = 'completed')                      as last_answer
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
  from w where d24 and status in ('completed', 'no-answer', 'busy')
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

fleet as (
  select sum(d_t) as d_t, sum(a_t) as a_t,
         sum(d_b) as d_b, sum(a_b) as a_b, sum(f_b) as f_b, sum(ff_b) as ff_b, sum(b_b) as b_b,
         sum(d_p) as d_p, sum(a_p) as a_p,
         sum(d_w) as d_w, sum(a_w) as a_w
  from agg
),

r as (
  select a.*,
         coalesce(s.fail_streak, 0)    as fail_streak,
         coalesce(s.streak_callees, 0) as streak_callees,
         coalesce(s.rang_streak, 0)    as rang_streak,
         a.d_b >= cfg.min_base         as own_normal,
         -- the number's normal for today's hours (or the fleet's, when it has too little history)
         case when a.d_b >= cfg.min_base then a.a_b::numeric  / a.d_b else fl.a_b::numeric  / nullif(fl.d_b, 0) end as p0,
         case when a.d_b >= cfg.min_base then a.f_b::numeric  / a.d_b else fl.f_b::numeric  / nullif(fl.d_b, 0) end as q0,
         case when a.d_b >= cfg.min_base then a.ff_b::numeric / a.d_b else fl.ff_b::numeric / nullif(fl.d_b, 0) end as ff0,
         case when a.d_b >= cfg.min_base then a.b_b::numeric  / a.d_b else fl.b_b::numeric  / nullif(fl.d_b, 0) end as b0,
         -- the number's normal over days 4-28
         case when a.d_p >= cfg.min_base then a.a_p::numeric  / a.d_p else fl.a_p::numeric  / nullif(fl.d_p, 0) end as pp,
         a.a_t::numeric  / nullif(a.d_t, 0)  as p_t,
         a.f_t::numeric  / nullif(a.d_t, 0)  as q_t,
         a.ff_t::numeric / nullif(a.d_t, 0)  as ff_rate,
         a.b_t::numeric  / nullif(a.d_t, 0)  as b_rate,
         a.a_3::numeric  / nullif(a.d_3, 0)  as p_3,
         a.a_w::numeric  / nullif(a.d_w, 0)  as p_w,
         fl.a_t::numeric / nullif(fl.d_t, 0) as p_fleet,
         fl.a_w::numeric / nullif(fl.d_w, 0) as p_fleet_w
  from agg a
  left join streaks s using (num)
  cross join fleet fl
  cross join cfg
),

z as (
  select r.*,
         (p_t - p0) / nullif(sqrt(p0 * (1 - p0) / nullif(d_t, 0)), 0)                     as z_ans,
         (q_t - q0) / nullif(sqrt(q0 * (1 - q0) / nullif(d_t, 0)), 0)                     as z_fail,
         (p_3 - pp) / nullif(sqrt(pp * (1 - pp) / nullif(d_3, 0)), 0)                     as z_3d,
         (p_w - p_fleet_w) / nullif(sqrt(p_fleet_w * (1 - p_fleet_w) / nullif(d_w, 0)), 0) as z_fleet,
         p_t / nullif(p0, 0)        as ratio_today,
         p_3 / nullif(pp, 0)        as ratio_3d,
         p_w / nullif(p_fleet_w, 0) as ratio_fleet
  from r
),

f as (
  select z.*, cfg.min_day,
    -- connectivity
    coalesce(fail_streak >= cfg.down_streak and streak_callees >= cfg.down_callees
             and last_dial >= cfg.now_ist - interval '30 minutes', false)                                 as x_down_streak,
    coalesce(d_h >= cfg.min_hour and f_h >= cfg.down_hour_fail * d_h, false)                              as x_down_hour,
    coalesce(d_t >= cfg.min_day and q_t >= greatest(2 * q0, q0 + 0.15) and z_fail >= 3, false)            as x_fail_spike,
    coalesce(d_t >= cfg.min_day and ff_t >= 5 and ff_rate >= greatest(3 * ff0, 0.20), false)              as x_fastfail,
    coalesce(d_t >= cfg.min_day and q_t >= q0 + 0.10 and z_fail >= 2, false)                              as w_fail,
    -- spam risk
    coalesce(d_3 >= cfg.min_3d and ratio_3d <= 0.60 and z_3d <= -3, false)                                as x_3d_drop,
    coalesce(d_t >= cfg.min_day and ratio_today <= 0.50 and z_ans <= -3, false)                           as x_today_drop,
    coalesce(d_w >= cfg.min_7d and ratio_fleet <= 0.50 and z_fleet <= -4, false)                          as x_fleet_low,
    coalesce(rang_streak >= cfg.spam_streak, false)                                                        as x_noans_streak,
    coalesce(d_t >= cfg.min_day and b_t >= 3 and b_rate >= greatest(3 * b0, 0.08), false)                 as x_busy_spike,
    coalesce(d_3 >= 30 and ratio_3d <= 0.78 and z_3d <= -2, false)                                        as w_3d_drop,
    coalesce(d_t >= cfg.min_day and ratio_today <= 0.70 and z_ans <= -2.5, false)                         as w_today_drop,
    coalesce(d_w >= cfg.min_7d and ratio_fleet <= 0.65 and z_fleet <= -3, false)                          as w_fleet_low,
    coalesce(rang_streak >= cfg.watch_streak, false)                                                       as w_streak
  from z, cfg
),

trend as (
  select num,
         string_agg(coalesce(d, 0) || ':' || coalesce(a, 0) || ':' || coalesce(fl, 0), ',' order by day) as trend_14d
  from (
    select n.num, g.day::date as day, x.d, x.a, x.fl
    from (select distinct num from agg) n
    cross join cfg
    cross join lateral generate_series(cfg.today - interval '13 days', cfg.today, interval '1 day') g(day)
    left join (
      select num, ts::date as day,
             count(*) filter (where status <> 'canceled') as d,
             count(*) filter (where status = 'completed') as a,
             count(*) filter (where status = 'failed')    as fl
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
      when x_down_streak or x_down_hour                                    then 'DOWN'
      when x_fail_spike or x_fastfail                                      then 'CONNECTIVITY'
      when x_3d_drop or x_today_drop or x_fleet_low or x_noans_streak
        or x_busy_spike                                                    then 'SPAM_RISK'
      when d_t = 0 and d_h = 0                                             then 'IDLE'
      when w_fail or w_3d_drop or w_today_drop or w_fleet_low or w_streak  then 'WATCH'
      when d_t < min_day                                                   then 'LOW_VOLUME'
      else 'HEALTHY'
    end as status
  from f
)

select
  o.num                                                   as exo_phone,
  o.status,
  case o.status when 'DOWN' then 1 when 'CONNECTIVITY' then 2 when 'SPAM_RISK' then 3
                when 'WATCH' then 4 when 'HEALTHY' then 5 when 'LOW_VOLUME' then 6 else 7 end as status_rank,
  concat_ws(' · ',
    case when x_down_streak then fail_streak || ' failed dials in a row (' || streak_callees || ' customers)' end,
    case when x_down_hour   then round(100.0 * f_h / d_h) || '% of last-hour dials failed' end,
    case when x_fail_spike or w_fail then 'Failures ' || round(100 * q_t) || '% today (normal ' || round(100 * q0) || '%)' end,
    case when x_fastfail    then 'Instant network rejects ' || round(100 * ff_rate) || '% (normal ' || round(100 * ff0) || '%)' end,
    case when x_today_drop or w_today_drop then 'Answer rate ' || round(100 * p_t) || '% today (normal ' || round(100 * p0) || '%)' end,
    case when x_3d_drop or w_3d_drop then '3-day answer rate ' || round(100 * p_3) || '% (was ' || round(100 * pp) || '%)' end,
    case when x_fleet_low or w_fleet_low then '7-day answer rate ' || round(100 * p_w) || '% vs fleet ' || round(100 * p_fleet_w) || '%' end,
    case when x_noans_streak or w_streak then rang_streak || ' calls rang unanswered in a row' end,
    case when x_busy_spike  then 'Rejected (busy) ' || round(100 * b_rate) || '% (normal ' || round(100 * b0) || '%)' end
  )                                                       as reasons,
  case when o.status = 'DOWN' then 0
       when d_t >= min_day then greatest(0, least(100, round(100
              * least(1.0, coalesce(p_t / nullif(p0, 0), 1))
              * least(1.0, coalesce((1 - q_t) / nullif(1 - q0, 0), 1)))))
  end                                                     as score,
  d_t  as dials_today,     a_t  as answered_today,  f_t as failed_today,   ff_t as fast_failed_today,
  b_t  as busy_today,      na_t as no_answer_today, c_t as canceled_today, s_t  as short_answered_today,
  talk_t as talk_seconds_today,
  d_h  as dials_hour,      a_h  as answered_hour,   f_h as failed_hour,
  round(100 * p_t, 1)       as answer_pct_today,
  round(100 * p0, 1)        as answer_pct_normal,
  round(100 * p_fleet, 1)   as answer_pct_fleet_today,
  round(100 * q_t, 1)       as fail_pct_today,
  round(100 * q0, 1)        as fail_pct_normal,
  round(100 * b_rate, 1)    as busy_pct_today,
  round(100 * p_3, 1)       as answer_pct_3d,
  round(100 * pp, 1)        as answer_pct_days4_28,
  round(100 * p_w, 1)       as answer_pct_7d,
  round(100 * p_fleet_w, 1) as answer_pct_fleet_7d,
  d_3 as dials_3d, d_p as dials_days4_28, d_w as dials_7d, d_b as dials_normal_window,
  own_normal,
  round(z_ans, 2)   as z_today,
  round(z_fail, 2)  as z_fail,
  round(z_3d, 2)    as z_3d,
  round(z_fleet, 2) as z_fleet,
  fail_streak, streak_callees, rang_streak,
  to_char(last_dial,   'YYYY-MM-DD HH24:MI:SS') as last_dial,
  to_char(last_answer, 'YYYY-MM-DD HH24:MI:SS') as last_answer,
  t.trend_14d
from out o
left join trend t using (num)
order by status_rank, score nulls last, dials_today desc
