# Design: Airport Investment Agent

Analysts ask in plain language where airport renovation could pay off. The agent picks from six typed tools, code computes every figure from public BTS and FAA data, and the model explains the result. Details are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Scoring

An airport's score is a weighted average of four national percentiles, over the latest 12 months:

| Component | Weight | Why |
|---|---|---|
| Full flights (passengers / seats) | 35 | The most direct sign that demand presses on supply |
| Passenger growth per year, over 3 years | 30 | Shows whether the pressure will last |
| Arrivals 15+ minutes late | 20 | A sign of strain, but weather and airlines cause delays too |
| Departing passengers | 15 | More people to earn from |

- Percentiles compare with all US airports with at least 1 million departing passengers, so a score does not depend on which airports were asked about.
- The weights are our judgment, not fitted to data. Users can change them in the chat.
- **The score is a proxy, not a return.** We have no construction cost, financing or fee data.
- What limits an airport (terminal, runway or regulation) is shown next to the score and never changes it. SFO ranks first nationally, but the FAA names its runways as a limit, so a larger terminal alone would not fix it.

**Unmet demand** cannot be observed. We estimate passengers turned away from full flights with the airline "spill" model, and always show a range: 960,000 to 6.5 million a year at SFO. It is better for comparing airports than as a figure.

## Key tradeoffs

| Choice | Gain | Cost |
|---|---|---|
| Load public files into PostgreSQL instead of calling APIs per question | Fast, repeatable answers that can be checked | Traffic data arrives 10 or more weeks after a month ends |
| Simple weighted percentiles instead of a trained model | Can be checked by hand | Nothing proves the weights are right |
| Live FAA status kept out of the score | Rankings do not change with today's weather | Two kinds of data to explain |
| Refuse periods that are not covered | No misleading figures | Some questions get alternatives instead of an answer |
| One agent loop with fixed tools, no generated SQL | Predictable and testable | New kinds of questions need new tools |

## Where AI is used

- **In the product:** the model understands the question, picks tools and their arguments, and explains the results. A second short call suggests follow-up questions. The model is told never to calculate or invent a figure. Rankings, percentiles and period checks are code, so the same data and weights give the same ranking.
- **Limits:** only the prompt stops the model from misquoting a figure, so each chat also shows the tool calls behind an answer. The automated tests script the model's replies. They do not measure how well a real model picks tools.
- **Any provider:** it works with any OpenAI-compatible API that supports tool calling.
- **In development:** Claude Code helped to plan, write and test the code. A person made the product and method decisions and approved each plan.

## Not covered

Limits are researched for only five airports (BDL, LAX, ORD, SFO, SNA). There are no user accounts, so anyone who can reach the server can read every chat. In production, ingest would run weekly with alerts. Next steps: cost and revenue data, more researched limits, and tests with a real model.
