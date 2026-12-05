# Literature summary: machine learning for antibiotic discovery

## The work

A short literature summary of 20 recent arXiv papers on machine learning for antibiotic and antimicrobial discovery.

- For each paper, one paid model call reads its abstract and extracts four things: the question the paper asks, its method, its main finding, and the evidence that finding rests on (the data, benchmark or experiment), or "not stated in the abstract" if it names none. The answer is four labelled lines.
- One more paid model call writes a synthesis of at most 150 words from those extractions, citing the papers by their arXiv IDs.

Every call sends one fixed prompt, built from a fixed prompt file and the dataset, with temperature 0 and seed 0.

## The dataset

`dataset.json`: 20 papers from the arXiv API, each with its arXiv ID, title, authors, date, link and abstract. Its SHA-256 is 589b3fc34c05065b27d6ba7cc1880f300d632788a6cbda20a50594cbf8b8b9b1. arXiv offers this metadata, abstracts included, under CC0 1.0.

## The plan

One line: 21 calls (20 extractions and 1 synthesis) of `llama3.2:3b` from `provider.providers.probono.eth`, at the provider's quoted price per call. At 0.001 USDC per call the budget is exactly 0.021 USDC. Nothing else is bought.

## The result

One self-contained HTML report, posted with the grant's result and fetched at the address the result names, whose SHA-256 is the result hash. It holds one row per paper with the four extracted items and the payment for that paper's call, the synthesis with its payment, and the totals for budget, spent and returned.

It shows what the money bought and that every part of it was paid for and recorded. It does not claim that the summary is good science: the extractions and the synthesis are the unreviewed output of a small model.
