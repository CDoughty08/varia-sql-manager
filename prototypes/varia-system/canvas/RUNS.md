# Every run of the frame times

Made by `run.mjs canvas --by-hand` on 2026-12-26 and in the night after it, on the PC named in [ANSWER.md](ANSWER.md),
which also says what the columns mean and what follows from them. No run is left out. A run that does not count stands
here with the reason, and the same run again below it. The raw file with the time of every frame is not in the
repository.

In the runs with a square the canvas is not drawn, so they have no work and no missing texts. In sessions 1 and 2 the
square moved over the still graph. The run without the canvas is new in session 3.

## Session 1

| Round | Steps | Path | Page: middle / slowest 1% / longest in ms / long frames | Screen: the same | Dropped by the browser | Work: middle / slowest 1% / longest in ms | Most texts missing, frames in a row | Others on the processor in %: before / during / busiest second | Counts |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 500 | a square over the still graph | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.99 / 17.02 / 0 | 0 |  |  | 32.6 / 33.5 / 48.4 | no: the processor was busy just before, the processor was busy during the run |
| 1 again 1 | 500 | a square over the still graph | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.92 / 17.04 / 0 | 0 |  |  | 22.7 / 25.7 / 44.5 | no: the processor was busy during the run |
| 1 again 2 | 500 | a square over the still graph | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.91 / 33.2 / 1 | 1 |  |  | 8.3 / 21.1 / 36 | yes |
| 1 | 500 | pan | 16.7 / 16.9 / 17.3 / 0 | 16.67 / 16.92 / 17.29 / 0 | 0 | 1.2 / 2.2 / 2.4 | 0, 0 | 12.2 / 17.5 / 27 | yes |
| 1 | 500 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.67 / 17 / 17.09 / 0 | 0 | 1.6 / 3 / 3.4 | 0, 0 | 14.7 / 19.6 / 32.1 | yes |
| 1 | 500 | zoom | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.88 / 17.07 / 0 | 0 | 1.2 / 2.7 / 4.6 | 603, 22 | 10.8 / 16.9 / 32.3 | yes |
| 1 | 100 | pan | 16.7 / 17.1 / 17.4 / 0 | 16.67 / 17.13 / 17.24 / 0 | 0 | 0.5 / 1.1 / 1.7 | 0, 0 | 12.6 / 13 / 18.7 | yes |
| 1 | 100 | pan from afar | 16.7 / 17 / 17.7 / 0 | 16.67 / 16.93 / 17.65 / 0 | 0 | 0.5 / 0.8 / 1 | 0, 0 | 14.2 / 16 / 30.5 | yes |
| 1 | 100 | zoom | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.89 / 17.08 / 0 | 0 | 0.7 / 1.7 / 3.2 | 34, 2 | 14.6 / 15 / 28 | yes |
| 1 | 1000 | pan | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.91 / 17.08 / 0 | 0 | 2.1 / 2.9 / 3.1 | 0, 0 | 50.5 / 12.9 / 17.7 | no: the processor was busy just before |
| 1 again 1 | 1000 | pan | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.92 / 17.05 / 0 | 0 | 2.2 / 3.4 / 3.9 | 0, 0 | 13.6 / 15.8 / 39.8 | yes |
| 1 | 1000 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.92 / 17.02 / 0 | 0 | 2.6 / 3.6 / 3.9 | 0, 0 | 12.6 / 23.1 / 64.1 | no: the processor was very busy for a second, another window came to the front |
| 1 again 1 | 1000 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.96 / 17.05 / 0 | 0 | 2.5 / 4.1 / 4.9 | 0, 0 | 34.5 / 16.2 / 37.1 | no: the processor was busy just before, another window came to the front |
| 1 again 2 | 1000 | pan from afar | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.84 / 16.93 / 0 | 0 | 2.1 / 4.2 / 5.9 | 0, 0 | 21.4 / 11.8 / 39.4 | yes |
| 1 | 1000 | zoom | 16.7 / 16.9 / 17.1 / 0 | 16.66 / 16.9 / 33.29 / 1 | 1 | 1.9 / 3.9 / 5 | 606, 21 | 8.2 / 17.4 / 24.6 | no: another window came to the front |
| 1 again 1 | 1000 | zoom | 16.7 / 16.9 / 17.2 / 0 | 16.67 / 16.89 / 33.33 / 2 | 0 | 2.4 / 4.4 / 7.7 | 606, 21 | 12.5 / 13 / 23.4 | no: another window came to the front |
| 1 again 2 | 1000 | zoom | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.89 / 33.35 / 1 | 0 | 2 / 3.4 / 4.3 | 606, 21 | 11.5 / 9.5 / 16.2 | yes |
| 2 | 500 | a square over the still graph | 16.7 / 16.9 / 19.6 / 0 | 16.67 / 17.01 / 19.66 / 0 | 0 |  |  | 10.8 / 12.7 / 20 | yes |
| 2 | 500 | pan | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.92 / 16.97 / 0 | 0 | 1.3 / 2.3 / 2.8 | 0, 0 | 16.1 / 28.8 / 67.4 | no: the processor was busy during the run, the processor was very busy for a second, another window came to the front |
| 2 again 1 | 500 | pan | 16.7 / 17 / 17 / 0 | 16.65 / 16.96 / 33.32 / 4 | 1 | 1.4 / 2.7 / 3.5 | 0, 0 | 17.4 / 16.8 / 25.9 | no: another window came to the front |
| 2 again 2 | 500 | pan | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.89 / 16.94 / 0 | 0 | 1.3 / 2.4 / 2.9 | 0, 0 | 26.6 / 16.8 / 32.2 | no: the processor was busy just before, another window came to the front |
| 2 again 3 | 500 | pan | 16.7 / 16.9 / 17.6 / 0 | 16.67 / 16.93 / 33.33 / 2 | 0 | 1.4 / 2.3 / 2.8 | 0, 0 | 12.5 / 20.3 / 35.6 | no: another window came to the front |
| 2 again 4 | 500 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.09 / 33.37 / 3 | 0 | 1.4 / 2.7 / 3.6 | 0, 0 | 19.6 / 15.2 / 20.8 | no: another window came to the front |
| 2 | 500 | pan from afar | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.93 / 17.19 / 0 | 0 | 1.4 / 2.7 / 3.5 | 0, 0 | 19.7 / 11.3 / 20.1 | no: another window came to the front |
| 2 again 1 | 500 | pan from afar | 16.7 / 33.3 / 50 / 7 | 16.67 / 33.37 / 50.08 / 21 | 2 | 1.8 / 3.4 / 3.8 | 0, 0 | 16.9 / 22.5 / 28.5 | no: another window came to the front |
| 2 again 2 | 500 | pan from afar | 16.7 / 16.9 / 17.1 / 0 | 16.63 / 33.34 / 33.43 / 23 | 1 | 1.6 / 2.7 / 3.2 | 0, 0 | 7.5 / 15.7 / 22 | no: another window came to the front |
| 2 again 3 | 500 | pan from afar | 16.7 / 17.1 / 17.3 / 0 | 16.67 / 33.38 / 33.44 / 46 | 0 | 1.6 / 2.7 / 3.1 | 0, 0 | 13.1 / 10.6 / 15.7 | yes |
| 2 | 500 | zoom | 16.7 / 16.9 / 17.2 / 0 | 16.67 / 16.93 / 17.15 / 0 | 0 | 1.1 / 2.6 / 4.3 | 603, 22 | 11.3 / 15.9 / 20.1 | yes |
| 2 | 100 | pan | 16.7 / 17 / 17.5 / 0 | 16.67 / 16.91 / 17.36 / 0 | 0 | 0.6 / 1.3 / 1.5 | 0, 0 | 13.4 / 22.7 / 48.8 | yes |
| 2 | 100 | pan from afar | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.92 / 17.03 / 0 | 0 | 0.5 / 0.8 / 1 | 0, 0 | 7.4 / 10.8 / 24.2 | yes |
| 2 | 100 | zoom | 16.7 / 17.2 / 33.6 / 1 | 16.67 / 17.12 / 50.04 / 1 | 0 | 0.6 / 1.9 / 2.7 | 34, 2 | 22.8 / 15.8 / 29.8 | yes |
| 2 | 1000 | pan | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.91 / 16.98 / 0 | 0 | 2.2 / 3.3 / 4.2 | 0, 0 | 9 / 11.3 / 32.2 | yes |
| 2 | 1000 | pan from afar | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.88 / 16.92 / 0 | 0 | 2.5 / 3.4 / 3.6 | 0, 0 | 5.9 / 8.7 / 11.7 | yes |
| 2 | 1000 | zoom | 16.7 / 16.9 / 17.2 / 0 | 16.63 / 16.82 / 33.32 / 1 | 1 | 2 / 3.6 / 4.6 | 606, 21 | 12.5 / 9.8 / 17.3 | yes |
| 3 | 500 | a square over the still graph | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.9 / 17.07 / 0 | 0 |  |  | 7.9 / 16.8 / 44.2 | yes |
| 3 | 500 | pan | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.91 / 17.08 / 0 | 0 | 1.2 / 2.2 / 3.1 | 0, 0 | 8.5 / 8.7 / 15.2 | yes |
| 3 | 500 | pan from afar | 16.7 / 17.1 / 17.4 / 0 | 16.67 / 17.04 / 17.44 / 0 | 0 | 1.6 / 2.7 / 3.3 | 0, 0 | 8.1 / 11.9 / 43.5 | yes |
| 3 | 500 | zoom | 16.7 / 17.1 / 17.3 / 0 | 16.67 / 17.04 / 17.29 / 0 | 0 | 1.2 / 2.8 / 4.1 | 603, 22 | 9.3 / 11.3 / 30.1 | yes |
| 3 | 100 | pan | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.89 / 17.08 / 0 | 0 | 0.6 / 1.1 / 1.4 | 0, 0 | 7.7 / 13.7 / 23.5 | yes |
| 3 | 100 | pan from afar | 16.7 / 16.9 / 17.2 / 0 | 16.67 / 16.93 / 17.26 / 0 | 0 | 0.5 / 0.8 / 1.1 | 0, 0 | 24.3 / 11.3 / 21.1 | yes |
| 3 | 100 | zoom | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.88 / 16.91 / 0 | 0 | 0.7 / 1.6 / 2.6 | 34, 2 | 10.9 / 20.3 / 36 | yes |
| 3 | 1000 | pan | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.91 / 33.28 / 1 | 0 | 2.1 / 3 / 3.4 | 0, 0 | 12.5 / 15.9 / 38.7 | yes |
| 3 | 1000 | pan from afar | 16.7 / 16.9 / 17.2 / 0 | 16.67 / 16.9 / 17.16 / 0 | 0 | 2.6 / 3.6 / 4.5 | 0, 0 | 14.3 / 15.5 / 22 | yes |
| 3 | 1000 | zoom | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.89 / 33.4 / 1 | 0 | 1.9 / 3.6 / 4.3 | 606, 21 | 25.1 / 17.3 / 27.3 | no: the processor was busy just before |
| 3 again 1 | 1000 | zoom | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.9 / 33.28 / 1 | 0 | 2 / 3.4 / 4.2 | 606, 21 | 13.5 / 16.9 / 26.5 | yes |
| 4 | 500 | a square over the still graph | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.89 / 17 / 0 | 0 |  |  | 12.8 / 13.9 / 24.1 | yes |
| 4 | 500 | pan | 16.7 / 17.2 / 17.4 / 0 | 16.5 / 17.09 / 33.29 / 1 | 1 | 1.2 / 2.2 / 3.2 | 0, 0 | 20.1 / 11.7 / 19.9 | yes |
| 4 | 500 | pan from afar | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.09 / 17.19 / 0 | 0 | 1.6 / 2.7 / 2.9 | 0, 0 | 11.3 / 13.7 / 18.5 | yes |
| 4 | 500 | zoom | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.93 / 17.16 / 0 | 0 | 1.1 / 2.4 / 3.6 | 603, 22 | 9 / 10.2 / 13.6 | yes |
| 4 | 100 | pan | 16.7 / 17.1 / 17.5 / 0 | 16.67 / 17.13 / 17.42 / 0 | 0 | 0.6 / 1.2 / 1.5 | 0, 0 | 11.3 / 9.7 / 13.3 | yes |
| 4 | 100 | pan from afar | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.88 / 16.95 / 0 | 0 | 0.5 / 0.8 / 0.9 | 0, 0 | 7.6 / 11.4 / 17.1 | yes |
| 4 | 100 | zoom | 16.7 / 17 / 17.3 / 0 | 16.67 / 16.92 / 17.31 / 0 | 0 | 0.6 / 1.7 / 2.2 | 34, 2 | 8 / 12.9 / 22 | yes |
| 4 | 1000 | pan | 16.7 / 17.1 / 17.3 / 0 | 16.65 / 17.05 / 33.37 / 2 | 1 | 2.1 / 3.1 / 3.6 | 0, 0 | 13.5 / 9.1 / 11.1 | yes |
| 4 | 1000 | pan from afar | 16.7 / 17.2 / 17.6 / 0 | 16.67 / 17.23 / 17.54 / 0 | 0 | 2.6 / 3.7 / 4.3 | 0, 0 | 8.4 / 11 / 15.7 | yes |
| 4 | 1000 | zoom | 16.7 / 17 / 17.1 / 0 | 16.55 / 16.9 / 33.39 / 2 | 1 | 2.3 / 4.2 / 4.5 | 606, 21 | 11.2 / 21.3 / 43.6 | yes |
| 5 | 500 | a square over the still graph | 16.7 / 17 / 17.6 / 0 | 16.65 / 16.89 / 33.35 / 1 | 1 |  |  | 18.1 / 36.1 / 55.5 | no: the processor was busy during the run, the processor was very busy for a second |
| 5 again 1 | 500 | a square over the still graph | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.89 / 17.08 / 0 | 0 |  |  | 16.8 / 20.8 / 32.6 | yes |
| 5 | 500 | pan | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.88 / 16.95 / 0 | 0 | 1.4 / 2.7 / 3.1 | 0, 0 | 19.4 / 40.1 / 51.3 | no: the processor was busy during the run, the processor was very busy for a second |
| 5 again 1 | 500 | pan | 16.7 / 16.9 / 17.4 / 0 | 16.67 / 16.9 / 17.38 / 0 | 0 | 1.5 / 2.5 / 2.9 | 0, 0 | 38.7 / 32.8 / 50 | no: the processor was busy just before, the processor was busy during the run |
| 5 again 2 | 500 | pan | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.91 / 17.03 / 0 | 0 | 1.5 / 2.7 / 3.1 | 0, 0 | 39.3 / 33 / 48.2 | no: the processor was busy just before, the processor was busy during the run |
| 5 again 3 | 500 | pan | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.89 / 16.97 / 0 | 0 | 1.4 / 2.4 / 2.6 | 0, 0 | 33.3 / 31.9 / 70.4 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 5 again 4 | 500 | pan | 16.7 / 17 / 50 / 2 | 16.67 / 33.35 / 50.03 / 8 | 1 | 1.6 / 2.8 / 5.3 | 0, 0 | 66.5 / 36.1 / 48 | no: the processor was busy just before, the processor was busy during the run, another window came to the front |
| 5 | 500 | pan from afar | 16.7 / 17.3 / 33.6 / 5 | 16.61 / 17.23 / 66.68 / 9 | 6 | 2 / 3.5 / 4 | 0, 0 | 38.1 / 35.2 / 49.5 | no: the processor was busy just before, the processor was busy during the run, another window came to the front |
| 5 again 1 | 500 | pan from afar | 16.7 / 17.2 / 21 / 0 | 16.5 / 17.08 / 33.38 / 2 | 1 | 1.8 / 3.3 / 4.6 | 0, 0 | 15.8 / 11.6 / 18.6 | no: another window came to the front |
| 5 again 2 | 500 | pan from afar | 16.7 / 17.2 / 17.6 / 0 | 16.67 / 17.22 / 17.53 / 0 | 0 | 1.4 / 2.5 / 3.1 | 0, 0 | 10.5 / 11.6 / 16.8 | yes |
| 5 | 500 | zoom | 16.7 / 17 / 17.3 / 0 | 16.67 / 16.99 / 17.43 / 0 | 0 | 1.3 / 3.1 / 3.9 | 603, 22 | 10.9 / 14.1 / 23 | yes |
| 5 | 100 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.93 / 17.16 / 0 | 0 | 0.5 / 1.1 / 1.6 | 0, 0 | 11.4 / 15 / 31.7 | yes |
| 5 | 100 | pan from afar | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.9 / 17.05 / 0 | 0 | 0.5 / 0.8 / 1.1 | 0, 0 | 14.5 / 11.6 / 15.8 | yes |
| 5 | 100 | zoom | 16.7 / 17.4 / 17.8 / 0 | 16.67 / 17.39 / 17.85 / 0 | 0 | 0.6 / 1.9 / 2.5 | 34, 2 | 15.5 / 11.9 / 17.9 | yes |
| 5 | 1000 | pan | 16.7 / 17 / 17.1 / 0 | 16.68 / 17 / 17.11 / 0 | 0 | 2.1 / 3.2 / 3.4 | 0, 0 | 8 / 13.8 / 22.2 | yes |
| 5 | 1000 | pan from afar | 16.7 / 17.2 / 17.9 / 0 | 16.54 / 17.01 / 33.36 / 1 | 1 | 2.5 / 3.5 / 4 | 0, 0 | 10.4 / 8.7 / 10 | yes |
| 5 | 1000 | zoom | 16.7 / 17.7 / 18 / 0 | 16.67 / 17.71 / 18.06 / 0 | 0 | 1.9 / 3.8 / 4.3 | 606, 21 | 9 / 8.2 / 12.9 | yes |

## Session 2

| Round | Steps | Path | Page: middle / slowest 1% / longest in ms / long frames | Screen: the same | Dropped by the browser | Work: middle / slowest 1% / longest in ms | Most texts missing, frames in a row | Others on the processor in %: before / during / busiest second | Counts |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 500 | a square over the still graph | 16.7 / 17.1 / 17.4 / 0 | 16.67 / 17.03 / 17.43 / 0 | 0 |  |  | 9.1 / 10.5 / 18.5 | yes |
| 1 | 500 | pan | 16.7 / 17.6 / 18.1 / 0 | 16.66 / 17.65 / 33.34 / 2 | 1 | 1.1 / 2.3 / 2.6 | 0, 0 | 26.1 / 10.6 / 14.5 | no: the processor was busy just before |
| 1 again 1 | 500 | pan | 16.7 / 17.3 / 17.4 / 0 | 16.68 / 17.28 / 17.48 / 0 | 0 | 1 / 1.9 / 2.2 | 0, 0 | 8.5 / 10.6 / 17.1 | yes |
| 1 | 500 | pan from afar | 16.7 / 17.6 / 17.7 / 0 | 16.67 / 17.53 / 17.67 / 0 | 0 | 1.2 / 2.1 / 2.3 | 0, 0 | 8.5 / 9.2 / 12.7 | yes |
| 1 | 500 | zoom | 16.7 / 17.1 / 17.3 / 0 | 16.67 / 17.07 / 17.19 / 0 | 0 | 1.1 / 2.6 / 4.6 | 603, 22 | 7.9 / 8.6 / 10.6 | yes |
| 1 | 100 | pan | 16.7 / 17.2 / 17.3 / 0 | 16.67 / 17.23 / 33.17 / 1 | 0 | 0.5 / 1.2 / 1.6 | 0, 0 | 12.6 / 11.6 / 16.9 | yes |
| 1 | 100 | pan from afar | 16.7 / 17.2 / 17.3 / 0 | 16.67 / 17.15 / 17.28 / 0 | 0 | 0.6 / 0.9 / 1.2 | 0, 0 | 9.9 / 9 / 12.5 | yes |
| 1 | 100 | zoom | 16.7 / 17.6 / 17.9 / 0 | 16.67 / 17.57 / 17.95 / 0 | 0 | 0.6 / 1.7 / 2.2 | 34, 2 | 8.2 / 9.8 / 13.1 | yes |
| 1 | 1000 | pan | 16.7 / 17 / 17.7 / 0 | 16.65 / 16.98 / 33.24 / 1 | 1 | 1.9 / 3 / 3.7 | 0, 0 | 8.4 / 9.8 / 12.7 | yes |
| 1 | 1000 | pan from afar | 16.7 / 17 / 17.3 / 0 | 16.67 / 17.06 / 17.27 / 0 | 0 | 1.9 / 3.1 / 4.3 | 0, 0 | 9 / 12.9 / 24.5 | yes |
| 1 | 1000 | zoom | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.03 / 17.32 / 0 | 0 | 2.1 / 3.7 / 5.6 | 606, 21 | 13.2 / 8.9 / 12.2 | yes |
| 2 | 500 | a square over the still graph | 16.7 / 17 / 17.5 / 0 | 16.67 / 17 / 17.54 / 0 | 0 |  |  | 11.3 / 10.5 / 18.4 | yes |
| 2 | 500 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.95 / 17.16 / 0 | 0 | 1 / 1.8 / 2.2 | 0, 0 | 6.6 / 11.7 / 15.5 | yes |
| 2 | 500 | pan from afar | 16.7 / 17.1 / 17.4 / 0 | 16.67 / 17.11 / 33.33 / 2 | 0 | 1.3 / 2.3 / 2.7 | 0, 0 | 13.4 / 18.7 / 28.7 | yes |
| 2 | 500 | zoom | 16.7 / 17.1 / 17.3 / 0 | 16.67 / 17.06 / 17.32 / 0 | 0 | 1.1 / 2.5 / 3.2 | 603, 22 | 8.2 / 10.8 / 17.7 | yes |
| 2 | 100 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.01 / 17.24 / 0 | 0 | 0.6 / 1.2 / 1.3 | 0, 0 | 9.3 / 15.5 / 32.2 | yes |
| 2 | 100 | pan from afar | 16.7 / 17 / 17.4 / 0 | 16.59 / 16.97 / 33.29 / 1 | 1 | 0.5 / 0.9 / 0.9 | 0, 0 | 6.8 / 9.7 / 16.1 | yes |
| 2 | 100 | zoom | 16.7 / 17.3 / 17.6 / 0 | 16.67 / 17.38 / 17.62 / 0 | 0 | 0.6 / 1.6 / 2.4 | 34, 2 | 8.7 / 8.7 / 10.3 | yes |
| 2 | 1000 | pan | 16.7 / 17.3 / 17.6 / 0 | 16.67 / 17.28 / 17.58 / 0 | 0 | 1.9 / 2.8 / 3.7 | 0, 0 | 14 / 10.3 / 15.9 | yes |
| 2 | 1000 | pan from afar | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.03 / 17.27 / 0 | 0 | 2.4 / 3.6 / 4.3 | 0, 0 | 12.3 / 15.5 / 35.9 | yes |
| 2 | 1000 | zoom | 16.7 / 17.1 / 17.2 / 0 | 16.63 / 17.06 / 33.31 / 1 | 1 | 1.7 / 3.4 / 4.3 | 606, 21 | 27.7 / 12.8 / 20.9 | no: the processor was busy just before |
| 2 again 1 | 1000 | zoom | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.94 / 33.29 / 1 | 0 | 2 / 3.6 / 4.8 | 606, 21 | 8.3 / 26.5 / 63.2 | no: the processor was busy during the run, the processor was very busy for a second, another window came to the front |
| 2 again 2 | 1000 | zoom | 16.7 / 17 / 17.3 / 0 | 16.64 / 17 / 33.37 / 4 | 1 | 2 / 4.9 / 5.5 | 606, 21 | 8.9 / 10.5 / 17 | yes |
| 3 | 500 | a square over the still graph | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.95 / 17.03 / 0 | 0 |  |  | 10.2 / 8.5 / 10.7 | yes |
| 3 | 500 | pan | 16.7 / 17.4 / 17.8 / 0 | 16.67 / 17.43 / 17.67 / 0 | 0 | 1.2 / 2.2 / 3.5 | 0, 0 | 9.5 / 9.4 / 16.2 | yes |
| 3 | 500 | pan from afar | 16.7 / 17.1 / 17.3 / 0 | 16.67 / 17.07 / 17.29 / 0 | 0 | 1.3 / 2.2 / 2.9 | 0, 0 | 12 / 7.7 / 10.9 | yes |
| 3 | 500 | zoom | 16.7 / 17.3 / 17.5 / 0 | 16.67 / 17.19 / 17.5 / 0 | 0 | 1.2 / 2.4 / 3.2 | 603, 22 | 9.9 / 12 / 19.8 | yes |
| 3 | 100 | pan | 16.7 / 17.3 / 17.8 / 0 | 16.67 / 17.29 / 17.77 / 0 | 0 | 0.6 / 1.2 / 1.8 | 0, 0 | 10.6 / 8.6 / 11.9 | yes |
| 3 | 100 | pan from afar | 16.7 / 17.5 / 17.7 / 0 | 16.67 / 17.5 / 17.67 / 0 | 0 | 0.6 / 0.9 / 1.1 | 0, 0 | 8.7 / 9.4 / 14.7 | yes |
| 3 | 100 | zoom | 16.7 / 17 / 33.4 / 1 | 16.67 / 33.19 / 50.07 / 9 | 1 | 0.7 / 2.4 / 4.3 | 34, 2 | 14 / 16 / 20.5 | no: another window came to the front |
| 3 again 1 | 100 | zoom | 16.7 / 17.3 / 17.5 / 0 | 16.62 / 17.23 / 33.21 / 2 | 1 | 0.6 / 1.7 / 2.2 | 34, 2 | 16.5 / 10.5 / 18.6 | yes |
| 3 | 1000 | pan | 16.7 / 17.3 / 17.5 / 0 | 16.65 / 17.33 / 33.33 / 1 | 1 | 2 / 3 / 3.4 | 0, 0 | 9.5 / 8.1 / 15.5 | yes |
| 3 | 1000 | pan from afar | 16.7 / 17.1 / 33.4 / 2 | 16.66 / 33.37 / 50.07 / 23 | 1 | 2.8 / 4.9 / 6.6 | 0, 0 | 13.8 / 13.2 / 22.7 | no: another window came to the front |
| 3 again 1 | 1000 | pan from afar | 16.7 / 17 / 17.5 / 0 | 16.67 / 17.05 / 17.5 / 0 | 0 | 2.7 / 4.9 / 6.3 | 0, 0 | 7.6 / 8.7 / 12.6 | yes |
| 3 | 1000 | zoom | 16.7 / 17.2 / 17.3 / 0 | 16.67 / 17.16 / 17.36 / 0 | 0 | 1.9 / 3.9 / 4.3 | 606, 21 | 9.6 / 10.6 / 19.9 | no: another window came to the front |
| 3 again 1 | 1000 | zoom | 16.7 / 17.1 / 17.2 / 0 | 16.47 / 17.2 / 33.53 / 11 | 1 | 1.9 / 3.8 / 4.2 | 606, 21 | 17.6 / 10.6 / 14.9 | yes |
| 4 | 500 | a square over the still graph | 16.7 / 17 / 17.2 / 0 | 16.48 / 16.92 / 33.36 / 1 | 1 |  |  | 9.8 / 13.1 / 21.3 | no: another window came to the front |
| 4 again 1 | 500 | a square over the still graph | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.97 / 33.32 / 1 | 0 |  |  | 11 / 11.8 / 17.1 | yes |
| 4 | 500 | pan | 16.7 / 17.2 / 17.8 / 0 | 16.67 / 17.27 / 17.75 / 0 | 0 | 1.1 / 2.1 / 2.8 | 0, 0 | 10.9 / 11 / 26.3 | no: another window came to the front |
| 4 again 1 | 500 | pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 33.27 / 50.02 / 10 | 0 | 1.4 / 2.9 / 3.7 | 0, 0 | 8.8 / 13.5 / 25.4 | yes |
| 4 | 500 | pan from afar | 16.7 / 17.1 / 17.5 / 0 | 16.67 / 17.1 / 33.37 / 3 | 1 | 1.6 / 2.9 / 3.4 | 0, 0 | 9.4 / 16.6 / 30.9 | no: another window came to the front |
| 4 again 1 | 500 | pan from afar | 16.7 / 17 / 17.7 / 0 | 16.67 / 17.02 / 17.73 / 0 | 0 | 1.5 / 2.6 / 3.1 | 0, 0 | 10.9 / 11.8 / 17.9 | no: another window came to the front |
| 4 again 2 | 500 | pan from afar | 16.7 / 17 / 17.4 / 0 | 16.68 / 17.01 / 17.38 / 0 | 0 | 1.7 / 3.4 / 3.7 | 0, 0 | 7.6 / 9.1 / 13 | yes |
| 4 | 500 | zoom | 16.7 / 17.2 / 18 / 0 | 16.67 / 17.17 / 18.07 / 0 | 0 | 1.5 / 3.3 / 3.8 | 603, 22 | 8.5 / 12.5 / 20.1 | no: another window came to the front |
| 4 again 1 | 500 | zoom | 16.7 / 17.1 / 17.7 / 0 | 16.54 / 17.25 / 33.49 / 8 | 1 | 1.3 / 4 / 5.2 | 603, 22 | 5 / 8.4 / 11.8 | yes |
| 4 | 100 | pan | 16.7 / 17.3 / 17.5 / 0 | 16.67 / 17.19 / 17.53 / 0 | 0 | 0.6 / 1.2 / 1.5 | 0, 0 | 6.2 / 11.1 / 18.2 | no: another window came to the front |
| 4 again 1 | 100 | pan | 16.7 / 16.9 / 33.4 / 2 | 16.65 / 16.91 / 49.89 / 6 | 2 | 0.6 / 1.3 / 1.7 | 0, 0 | 11.9 / 24.4 / 41.2 | no: another window came to the front |
| 4 again 2 | 100 | pan | 16.7 / 17 / 17.3 / 0 | 16.67 / 16.97 / 17.21 / 0 | 0 | 0.6 / 1.2 / 1.9 | 0, 0 | 12.3 / 14.8 / 21.5 | yes |
| 4 | 100 | pan from afar | 16.7 / 17 / 33.3 / 3 | 16.67 / 33.3 / 50.04 / 12 | 1 | 0.6 / 1 / 1.6 | 0, 0 | 37.3 / 23.3 / 28.3 | no: the processor was busy just before, another window came to the front |
| 4 again 1 | 100 | pan from afar | 16.7 / 17.2 / 17.3 / 0 | 16.67 / 17.21 / 33.37 / 2 | 0 | 0.6 / 1.1 / 1.3 | 0, 0 | 20.9 / 17.3 / 24.7 | no: another window came to the front |
| 4 again 2 | 100 | pan from afar | 16.7 / 17 / 17.2 / 0 | 16.67 / 17 / 17.26 / 0 | 0 | 0.6 / 1 / 1.2 | 0, 0 | 20.9 / 21.5 / 46 | no: another window came to the front |
| 4 again 3 | 100 | pan from afar | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.94 / 33.39 / 4 | 0 | 0.6 / 0.9 / 0.9 | 0, 0 | 22.7 / 29.6 / 42.2 | no: the processor was busy during the run, another window came to the front |
| 4 again 4 | 100 | pan from afar | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 33.22 / 33.41 / 18 | 0 | 0.6 / 0.9 / 1 | 0, 0 | 48.3 / 25.7 / 38.5 | no: the processor was busy just before, the processor was busy during the run, another window came to the front |
| 4 | 100 | zoom | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.91 / 17 / 0 | 0 | 0.7 / 1.7 / 2.2 | 34, 2 | 12.5 / 20.1 / 39.3 | no: another window came to the front |
| 4 again 1 | 100 | zoom | 16.7 / 17.3 / 33.4 / 1 | 16.17 / 17.11 / 50.02 / 3 | 2 | 0.7 / 2.7 / 3.5 | 34, 2 | 13.1 / 9.3 / 16.5 | yes |
| 4 | 1000 | pan | 16.7 / 17.4 / 17.8 / 0 | 16.68 / 17.45 / 17.84 / 0 | 0 | 1.6 / 2.5 / 2.9 | 0, 0 | 8.7 / 9.2 / 17.5 | yes |
| 4 | 1000 | pan from afar | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.9 / 17.03 / 0 | 0 | 3.1 / 4.9 / 5.7 | 0, 0 | 32.3 / 20.5 / 33.7 | no: the processor was busy just before, another window came to the front |
| 4 again 1 | 1000 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.95 / 17.1 / 0 | 0 | 3 / 5.1 / 5.4 | 0, 0 | 10.8 / 11.8 / 17.7 | yes |
| 4 | 1000 | zoom | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.97 / 33.32 / 1 | 0 | 1.5 / 3.1 / 4.1 | 606, 21 | 13.8 / 12.1 / 16.7 | yes |
| 5 | 500 | a square over the still graph | 16.7 / 17 / 17 / 0 | 16.67 / 16.94 / 17.03 / 0 | 0 |  |  | 11.5 / 12.3 / 17.8 | yes |
| 5 | 500 | pan | 16.7 / 17.2 / 17.5 / 0 | 16.67 / 17.27 / 17.55 / 0 | 0 | 1 / 1.9 / 2.3 | 0, 0 | 11.1 / 11.3 / 16.4 | yes |
| 5 | 500 | pan from afar | 16.7 / 17.2 / 17.4 / 0 | 16.67 / 17.13 / 17.47 / 0 | 0 | 1.2 / 2.1 / 3.7 | 0, 0 | 6.8 / 11.8 / 21.1 | yes |
| 5 | 500 | zoom | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.94 / 17 / 0 | 0 | 1.4 / 2.9 / 4.1 | 603, 22 | 13.7 / 17.9 / 22.2 | yes |
| 5 | 100 | pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.99 / 17.14 / 0 | 0 | 0.6 / 1.1 / 1.4 | 0, 0 | 12.6 / 12.3 / 16.3 | yes |
| 5 | 100 | pan from afar | 16.7 / 17 / 17.4 / 0 | 16.67 / 16.99 / 17.32 / 0 | 0 | 0.6 / 0.9 / 1 | 0, 0 | 14.9 / 13.6 / 22.5 | yes |
| 5 | 100 | zoom | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.01 / 17.3 / 0 | 0 | 0.6 / 1.8 / 2.2 | 34, 2 | 16.5 / 10.7 / 14 | yes |
| 5 | 1000 | pan | 16.7 / 17.1 / 17.5 / 0 | 16.6 / 17.03 / 33.34 / 2 | 1 | 2.1 / 3 / 3.5 | 0, 0 | 13.1 / 10.5 / 15.1 | yes |
| 5 | 1000 | pan from afar | 16.7 / 17.2 / 17.4 / 0 | 16.67 / 17.18 / 17.37 / 0 | 0 | 2.5 / 3.6 / 3.9 | 0, 0 | 8.9 / 9.8 / 19.1 | yes |
| 5 | 1000 | zoom | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.97 / 33.73 / 5 | 0 | 2.3 / 4.4 / 5.2 | 606, 21 | 41.8 / 30.2 / 62 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second, another window came to the front |
| 5 again 1 | 1000 | zoom | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.89 / 33.35 / 1 | 0 | 2.1 / 3.9 / 5.1 | 606, 21 | 27.2 / 25.1 / 35.1 | no: the processor was busy just before, the processor was busy during the run, another window came to the front |
| 5 again 2 | 1000 | zoom | 16.7 / 16.8 / 17 / 0 | 16.67 / 16.83 / 33.32 / 1 | 0 | 2 / 3.4 / 4.1 | 606, 21 | 23.1 / 17 / 24.2 | no: another window came to the front |
| 5 again 3 | 1000 | zoom | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.96 / 33.36 / 2 | 0 | 2.3 / 4.1 / 4.6 | 606, 21 | 17.5 / 22.1 / 42.1 | no: another window came to the front |
| 5 again 4 | 1000 | zoom | 16.7 / 17 / 17.4 / 0 | 16.67 / 16.92 / 33.28 / 1 | 0 | 1.9 / 3.9 / 4.7 | 606, 21 | 41.2 / 33.7 / 44.6 | no: the processor was busy just before, the processor was busy during the run |

## Session 3

| Round | Steps | Path | Page: middle / slowest 1% / longest in ms / long frames | Screen: the same | Dropped by the browser | Work: middle / slowest 1% / longest in ms | Most texts missing, frames in a row | Others on the processor in %: before / during / busiest second | Counts |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 500 | a square over the still graph | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.02 / 17.15 / 0 | 0 |  |  | 14.3 / 16.4 / 23.7 | yes |
| 1 |  | a square without the canvas | 16.7 / 17 / 17.2 / 0 | 16.66 / 16.99 / 33.39 / 1 | 1 |  |  | 11.8 / 13.2 / 19.8 | yes |
| 1 | 500 | pan | 16.7 / 17.1 / 17.3 / 0 | 16.36 / 17.06 / 33.31 / 1 | 1 | 1 / 2 / 2.5 | 0, 0 | 10.8 / 12.9 / 18.7 | yes |
| 1 | 500 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.98 / 17.16 / 0 | 0 | 1.2 / 2 / 2.2 | 0, 0 | 12.6 / 12.4 / 18.1 | yes |
| 1 | 500 | zoom | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.95 / 17.14 / 0 | 0 | 1.3 / 3 / 4.7 | 603, 22 | 11.7 / 13.5 / 17.7 | yes |
| 1 | 100 | pan | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.92 / 17.01 / 0 | 0 | 0.6 / 1.2 / 1.8 | 0, 0 | 21.5 / 12.6 / 18.7 | yes |
| 1 | 100 | pan from afar | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.96 / 17.15 / 0 | 0 | 0.6 / 0.9 / 1 | 0, 0 | 15.7 / 14.5 / 18.8 | yes |
| 1 | 100 | zoom | 16.7 / 16.9 / 17.2 / 0 | 16.68 / 16.94 / 17.12 / 0 | 0 | 0.6 / 1.5 / 2.4 | 34, 2 | 16.2 / 12 / 17.2 | yes |
| 1 | 1000 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 17 / 17.23 / 0 | 0 | 1.9 / 3 / 3.6 | 0, 0 | 12.6 / 11.3 / 17.2 | yes |
| 1 | 1000 | pan from afar | 16.7 / 17 / 17.2 / 0 | 16.64 / 16.93 / 33.31 / 1 | 1 | 2.4 / 3.5 / 4 | 0, 0 | 12.1 / 12.9 / 21 | yes |
| 1 | 1000 | zoom | 16.7 / 17.5 / 17.9 / 0 | 16.67 / 17.46 / 17.79 / 0 | 0 | 2 / 3.6 / 4.6 | 606, 21 | 10.5 / 8.5 / 12.7 | yes |
| 1 |  | a square without the canvas | 16.7 / 17.3 / 17.7 / 0 | 16.67 / 17.31 / 17.75 / 0 | 0 |  |  | 7.8 / 8.7 / 13.1 | yes |
| 2 | 500 | a square over the still graph | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.97 / 17.12 / 0 | 0 |  |  | 14.9 / 13.2 / 17.9 | yes |
| 2 |  | a square without the canvas | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.97 / 17.19 / 0 | 0 |  |  | 12.2 / 16.9 / 32 | yes |
| 2 | 500 | pan | 16.7 / 17 / 17.1 / 0 | 16.68 / 17.01 / 17.08 / 0 | 0 | 1 / 1.8 / 2.1 | 0, 0 | 10 / 10.5 / 15.3 | yes |
| 2 | 500 | pan from afar | 16.7 / 17.5 / 17.8 / 0 | 16.67 / 17.52 / 17.69 / 0 | 0 | 1.5 / 2.6 / 2.8 | 0, 0 | 9.6 / 12.1 / 22 | yes |
| 2 | 500 | zoom | 16.7 / 17.1 / 17.3 / 0 | 16.35 / 17.07 / 33.37 / 2 | 1 | 1.1 / 2.6 / 3.4 | 603, 22 | 13.9 / 12.8 / 16.5 | yes |
| 2 | 100 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.99 / 17.18 / 0 | 0 | 0.6 / 1.3 / 1.8 | 0, 0 | 13 / 13.2 / 18.5 | yes |
| 2 | 100 | pan from afar | 16.7 / 17.2 / 17.4 / 0 | 16.67 / 17.09 / 17.49 / 0 | 0 | 0.5 / 1 / 1.1 | 0, 0 | 6.6 / 10.2 / 16.4 | yes |
| 2 | 100 | zoom | 16.7 / 17.2 / 17.5 / 0 | 16.67 / 17.25 / 17.56 / 0 | 0 | 0.6 / 1.6 / 2.2 | 34, 2 | 15.1 / 11.2 / 17.1 | yes |
| 2 | 1000 | pan | 16.7 / 17.3 / 17.7 / 0 | 16.68 / 17.32 / 17.74 / 0 | 0 | 2.2 / 3.1 / 3.5 | 0, 0 | 8.1 / 9.4 / 12 | yes |
| 2 | 1000 | pan from afar | 16.7 / 17.7 / 18.5 / 0 | 16.67 / 17.73 / 18.6 / 0 | 0 | 1.7 / 2.8 / 3 | 0, 0 | 11.4 / 9.8 / 12.8 | yes |
| 2 | 1000 | zoom | 16.7 / 16.9 / 17.6 / 0 | 16.68 / 16.96 / 33.35 / 1 | 0 | 1.6 / 3 / 4.3 | 606, 21 | 17.1 / 12.1 / 18 | yes |
| 2 |  | a square without the canvas | 16.7 / 17.1 / 17.3 / 0 | 16.67 / 17.02 / 17.29 / 0 | 0 |  |  | 7.3 / 14.2 / 31.1 | yes |
| 3 | 500 | a square over the still graph | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.93 / 17.1 / 0 | 0 |  |  | 8 / 11.4 / 18.1 | yes |
| 3 |  | a square without the canvas | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.04 / 17.13 / 0 | 0 |  |  | 11.2 / 10.3 / 16.1 | yes |
| 3 | 500 | pan | 16.7 / 17.4 / 17.8 / 0 | 16.67 / 17.49 / 33.31 / 1 | 0 | 1 / 1.9 / 2 | 0, 0 | 9.2 / 12.3 / 16.5 | yes |
| 3 | 500 | pan from afar | 16.7 / 17.3 / 17.4 / 0 | 16.67 / 17.28 / 17.39 / 0 | 0 | 1.1 / 1.9 / 2.7 | 0, 0 | 7.4 / 8.5 / 13.4 | yes |
| 3 | 500 | zoom | 16.7 / 17.4 / 17.5 / 0 | 16.68 / 17.31 / 17.52 / 0 | 0 | 1.3 / 3 / 3.9 | 603, 22 | 9.5 / 9.4 / 13.8 | yes |
| 3 | 100 | pan | 16.7 / 17.5 / 17.8 / 0 | 16.67 / 17.56 / 17.74 / 0 | 0 | 0.5 / 1.1 / 1.5 | 0, 0 | 11.2 / 8.3 / 10 | yes |
| 3 | 100 | pan from afar | 16.7 / 17.3 / 17.5 / 0 | 16.67 / 17.28 / 17.49 / 0 | 0 | 0.6 / 0.9 / 1.1 | 0, 0 | 8.3 / 11.6 / 19 | yes |
| 3 | 100 | zoom | 16.7 / 17.6 / 17.8 / 0 | 16.67 / 17.58 / 33.3 / 2 | 1 | 0.6 / 1.7 / 2.8 | 34, 2 | 10.1 / 10.5 / 19.5 | yes |
| 3 | 1000 | pan | 16.7 / 17.4 / 17.6 / 0 | 16.68 / 17.36 / 17.53 / 0 | 0 | 2 / 3.1 / 3.9 | 0, 0 | 8.3 / 9 / 11.1 | yes |
| 3 | 1000 | pan from afar | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.91 / 16.98 / 0 | 0 | 2.7 / 3.7 / 4.4 | 0, 0 | 10.7 / 16.8 / 23 | yes |
| 3 | 1000 | zoom | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.02 / 17.2 / 0 | 0 | 2.1 / 3.6 / 4.6 | 606, 21 | 10.9 / 14.8 / 21 | yes |
| 3 |  | a square without the canvas | 16.7 / 17 / 17 / 0 | 16.67 / 16.93 / 16.99 / 0 | 0 |  |  | 19.1 / 11.4 / 13.7 | yes |
| 4 | 500 | a square over the still graph | 16.7 / 17 / 17.2 / 0 | 16.68 / 16.95 / 17.21 / 0 | 0 |  |  | 11.6 / 13.3 / 22.4 | yes |
| 4 |  | a square without the canvas | 16.7 / 17 / 17.2 / 0 | 16.68 / 16.95 / 17.21 / 0 | 0 |  |  | 11.6 / 12.5 / 15 | yes |
| 4 | 500 | pan | 16.7 / 17 / 17.4 / 0 | 16.62 / 16.95 / 33.3 / 1 | 1 | 1.1 / 2 / 2.4 | 0, 0 | 12.7 / 12.6 / 19.4 | yes |
| 4 | 500 | pan from afar | 16.7 / 17 / 17.4 / 0 | 16.67 / 17.03 / 17.35 / 0 | 0 | 1.3 / 2.1 / 3 | 0, 0 | 12.1 / 15.2 / 22.6 | yes |
| 4 | 500 | zoom | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.03 / 17.2 / 0 | 0 | 1.1 / 2.4 / 4 | 603, 22 | 12.5 / 14.1 / 19.2 | yes |
| 4 | 100 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.97 / 17.2 / 0 | 0 | 0.6 / 1.2 / 1.4 | 0, 0 | 14.6 / 14.4 / 20.5 | yes |
| 4 | 100 | pan from afar | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.96 / 17.02 / 0 | 0 | 0.5 / 0.8 / 0.8 | 0, 0 | 11.9 / 12.4 / 18.6 | yes |
| 4 | 100 | zoom | 16.7 / 17 / 17.3 / 0 | 16.67 / 16.96 / 17.25 / 0 | 0 | 0.7 / 1.8 / 2.8 | 34, 2 | 11.5 / 14.2 / 19.9 | yes |
| 4 | 1000 | pan | 16.7 / 17.1 / 17.6 / 0 | 16.67 / 17.02 / 17.55 / 0 | 0 | 2 / 2.8 / 3.6 | 0, 0 | 7.6 / 10.3 / 15.2 | yes |
| 4 | 1000 | pan from afar | 16.7 / 16.9 / 17 / 0 | 16.63 / 16.86 / 33.33 / 1 | 1 | 2.6 / 3.6 / 4.2 | 0, 0 | 14.4 / 14.4 / 18.6 | yes |
| 4 | 1000 | zoom | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.98 / 17.12 / 0 | 0 | 1.8 / 3.2 / 4.3 | 606, 21 | 11.2 / 12.7 / 17.9 | yes |
| 4 |  | a square without the canvas | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.94 / 17.13 / 0 | 0 |  |  | 11.7 / 14.2 / 21.5 | yes |
| 5 | 500 | a square over the still graph | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.95 / 17.12 / 0 | 0 |  |  | 11.4 / 12.5 / 14.7 | yes |
| 5 |  | a square without the canvas | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.96 / 17.07 / 0 | 0 |  |  | 11.4 / 12.6 / 16 | yes |
| 5 | 500 | pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.01 / 17.05 / 0 | 0 | 1 / 1.8 / 3.1 | 0, 0 | 13 / 11.1 / 15.4 | yes |
| 5 | 500 | pan from afar | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.94 / 17.11 / 0 | 0 | 1.2 / 2.1 / 2.5 | 0, 0 | 11.3 / 12 / 17.4 | yes |
| 5 | 500 | zoom | 16.7 / 17.2 / 17.3 / 0 | 16.67 / 17.14 / 33.33 / 2 | 0 | 1.2 / 2.8 / 3.4 | 603, 22 | 26.2 / 14.3 / 24.5 | no: the processor was busy just before |
| 5 again 1 | 500 | zoom | 16.7 / 17.1 / 17.3 / 0 | 16.58 / 16.99 / 33.51 / 1 | 1 | 1.3 / 2.8 / 4 | 603, 22 | 10.7 / 13.4 / 16.4 | yes |
| 5 | 100 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.97 / 17.19 / 0 | 0 | 0.6 / 1.3 / 1.6 | 0, 0 | 17.3 / 11.8 / 14 | yes |
| 5 | 100 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.04 / 17.1 / 0 | 0 | 0.5 / 0.9 / 1.3 | 0, 0 | 10.5 / 11.8 / 15.8 | yes |
| 5 | 100 | zoom | 16.7 / 17.1 / 17.5 / 0 | 16.67 / 17.12 / 17.49 / 0 | 0 | 0.6 / 1.6 / 2.5 | 34, 2 | 14.2 / 10.9 / 16.6 | yes |
| 5 | 1000 | pan | 16.7 / 17.4 / 17.7 / 0 | 16.67 / 17.43 / 17.65 / 0 | 0 | 2 / 2.9 / 3.2 | 0, 0 | 8.2 / 10 / 12.9 | yes |
| 5 | 1000 | pan from afar | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.99 / 17.19 / 0 | 0 | 2.6 / 3.5 / 3.9 | 0, 0 | 18.6 / 12.2 / 16.8 | yes |
| 5 | 1000 | zoom | 16.7 / 17 / 17.3 / 0 | 16.67 / 17.07 / 17.34 / 0 | 0 | 1.5 / 3 / 3.6 | 606, 21 | 7 / 8.8 / 13.1 | yes |
| 5 |  | a square without the canvas | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.92 / 17.01 / 0 | 0 |  |  | 24 / 21.8 / 38.5 | yes |

## Session 4

S0-04 made sessions 4 and 5 and the tries. They have no runs with 100 or 1,000 steps and none over the still graph. New
are the pan with nothing drawn, in which the page works as in the pan and the card gets an empty picture, and the two
drags.

In every frame the page asked the graphics card how long it had drawn. The column Card has what it answered. It includes
waiting for the screen, so it does not say how long the card works.

The session was stopped by hand in its fourth round, because most runs did not count and every pan from afar lost frames
at the same places. The [tries](#tries) came after that. The runs that count are in the answer like all others.

Two starts before it ended after one run each, because the script took a new page for a covered window. Their runs come
first.

| Round | Steps | Path | Page: middle / slowest 1% / longest in ms / long frames | Screen: the same | Long ones on the screen, ms from the start | Dropped by the browser | Work: middle / slowest 1% / longest in ms | Card: the same | Most texts missing, frames in a row | Others on the processor in %: before / during / busiest second | Counts |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | | a square without the canvas | 16.7 / 16.9 / 19.8 / 0 | 16.67 / 16.93 / 49.96 / 2 | not kept | 0 | | | | 54.1 / 51.5 / 60.6 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 1 | | a square without the canvas | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.94 / 17.14 / 0 | | 0 | | | | 8 / 12.1 / 22.8 | yes |
| 1 | | a square without the canvas | 16.7 / 17 / 17 / 0 | 16.67 / 16.97 / 17.03 / 0 | | 0 | | | | 25.4 / 24.7 / 35.4 | no: the processor was busy just before |
| 1 again 1 | | a square without the canvas | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.02 / 33.39 / 2 | 1917, 1984 | 0 | | | | 21.7 / 22.3 / 26.4 | yes |
| 1 | 500 | pan with nothing drawn | 16.7 / 16.8 / 16.9 / 0 | 16.67 / 16.78 / 16.99 / 0 | | 0 | 0.5 / 1.4 / 1.7 | 0 / 0.05 / 16.83 | 0, 0 | 22.3 / 24.5 / 37.8 | yes |
| 1 | 500 | pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.96 / 17.08 / 0 | | 0 | 1.5 / 2.6 / 3.3 | 16.55 / 16.93 / 31.94 | 0, 0 | 21.7 / 18.9 / 26.9 | yes |
| 1 | 500 | pan from afar | 16.7 / 16.9 / 17 / 0 | 16.67 / 33.38 / 33.55 / 25 | 1734, 2734, 2901, 3085, 3451, 4168, 4385, 4485, 4602, 4719, 5152, 5252, 5369, 5502, 5652, 6386, 7386, 7469, 7586, 7736, 8253, 8386, 8520, 8570, 9187 | 0 | 1.8 / 3 / 3.3 | 0.34 / 16.88 / 33.28 | 0, 0 | 14.8 / 19.5 / 25.8 | yes |
| 1 | 500 | zoom | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.97 / 17.08 / 0 | | 0 | 1.4 / 3.7 / 6.8 | 16.5 / 16.95 / 31.45 | 603, 22 | 17.2 / 19.3 / 28.8 | yes |
| 1 | 500 | drag | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.98 / 17.13 / 0 | | 0 | 1 / 1.6 / 2 | 16.55 / 16.93 / 17.15 | 0, 0 | 23.9 / 17 / 28.1 | yes |
| 1 | 500 | drag and pan | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.98 / 33.41 / 4 | 1767, 4251, 7169, 7203 | 0 | 1.1 / 2.2 / 2.3 | 16.56 / 16.9 / 33.31 | 0, 0 | 14 / 19.9 / 28.7 | yes |
| 2 | | a square without the canvas | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.02 / 17.09 / 0 | | 0 | | | | 12 / 36.7 / 54.6 | no: the processor was busy during the run, the processor was very busy for a second |
| 2 again 1 | | a square without the canvas | 16.7 / 17 / 17.4 / 0 | 16.67 / 17.01 / 17.35 / 0 | | 0 | | | | 40.1 / 35.5 / 42.9 | no: the processor was busy just before, the processor was busy during the run |
| 2 again 2 | | a square without the canvas | 16.7 / 17 / 17 / 0 | 16.67 / 17.01 / 17.09 / 0 | | 0 | | | | 39.8 / 35 / 46.1 | no: the processor was busy just before, the processor was busy during the run |
| 2 again 3 | | a square without the canvas | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.06 / 17.18 / 0 | | 0 | | | | 35.5 / 39.4 / 56.7 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 2 again 4 | | a square without the canvas | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.06 / 33.23 / 1 | 1934 | 0 | | | | 31.8 / 39.8 / 46.7 | no: the processor was busy just before, the processor was busy during the run |
| 2 | 500 | pan with nothing drawn | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.01 / 17.1 / 0 | | 0 | 0.5 / 1.4 / 1.7 | 0 / 0.2 / 16.98 | 0, 0 | 34.1 / 38.2 / 44.8 | no: the processor was busy just before, the processor was busy during the run |
| 2 again 1 | 500 | pan with nothing drawn | 16.7 / 17 / 17.1 / 0 | 16.67 / 17 / 17.13 / 0 | | 0 | 0.5 / 1.4 / 1.7 | 0 / 0.03 / 16.72 | 0, 0 | 40.8 / 36.4 / 40.8 | no: the processor was busy just before, the processor was busy during the run |
| 2 again 2 | 500 | pan with nothing drawn | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.02 / 33.35 / 1 | 1784 | 0 | 0.6 / 1.4 / 1.8 | 0 / 0.03 / 0.32 | 0, 0 | 35.2 / 38.9 / 49.2 | no: the processor was busy just before, the processor was busy during the run |
| 2 again 3 | 500 | pan with nothing drawn | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.03 / 17.3 / 0 | | 0 | 0.5 / 1.4 / 2 | 0 / 0.05 / 16.3 | 0, 0 | 42 / 38 / 45 | no: the processor was busy just before, the processor was busy during the run |
| 2 again 4 | 500 | pan with nothing drawn | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.94 / 17.05 / 0 | | 0 | 0.6 / 1.5 / 2 | 0 / 0.24 / 15.09 | 0, 0 | 34.1 / 39 / 42.9 | no: the processor was busy just before, the processor was busy during the run |
| 2 | 500 | pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.02 / 17.14 / 0 | | 0 | 1.4 / 2.4 / 2.7 | 16.56 / 16.97 / 17.09 | 0, 0 | 45.7 / 43.1 / 49.5 | no: the processor was busy just before, the processor was busy during the run |
| 2 again 1 | 500 | pan | 16.7 / 17 / 17.6 / 0 | 16.67 / 17.02 / 17.48 / 0 | | 0 | 1.4 / 2.5 / 2.6 | 16.56 / 16.96 / 31.91 | 0, 0 | 46.4 / 50.3 / 55.2 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 2 again 2 | 500 | pan | 16.7 / 17.1 / 17.4 / 0 | 16.67 / 17.13 / 33.33 / 1 | 1801 | 0 | 1.4 / 2.6 / 2.8 | 16.55 / 17.09 / 33.41 | 0, 0 | 49.7 / 51.2 / 62 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 2 again 3 | 500 | pan | 16.7 / 17 / 17.3 / 0 | 16.67 / 17.04 / 33.34 / 1 | 1801 | 0 | 1.5 / 2.5 / 2.8 | 16.56 / 17.02 / 33.09 | 0, 0 | 39 / 47.6 / 61.5 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 2 again 4 | 500 | pan | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.16 / 33.37 / 3 | 1767, 3818, 9887 | 0 | 1.5 / 2.4 / 2.8 | 16.55 / 17.02 / 33.31 | 0, 0 | 41.4 / 46.6 / 59.2 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 2 | 500 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.67 / 33.35 / 33.37 / 25 | 1651, 2734, 2901, 3084, 3451, 4168, 4385, 4485, 4602, 4702, 5152, 5252, 5369, 5652, 6386, 7386, 7469, 7520, 7586, 7736, 8253, 8387, 8520, 8570, 9187 | 0 | 1.8 / 2.9 / 3.2 | 0.34 / 16.95 / 33.15 | 0, 0 | 44 / 36.8 / 44.7 | no: the processor was busy just before, the processor was busy during the run |
| 2 again 1 | 500 | pan from afar | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 33.37 / 33.41 / 33 | 2718, 2884, 3068, 3385, 3435, 4135, 4352, 4468, 4585, 4685, 4985, 5085, 5135, 5235, 5352, 5452, 5635, 6069, 6319, 6369, 6586, 7353, 7453, 7570, 7703, 8220, 8370, 8453, 8503, 8553, 9154, 9254, 9487 | 0 | 1.4 / 2.5 / 2.7 | 16.55 / 16.87 / 17.04 | 0, 0 | 21.5 / 19.8 / 28.2 | yes |
| 2 | 500 | zoom | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.97 / 17.1 / 0 | | 0 | 1.5 / 3.4 / 3.8 | 13.31 / 15.35 / 15.61 | 603, 22 | 19.8 / 20.6 / 30.8 | yes |
| 2 | 500 | drag | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.1 / 33.31 / 3 | 1650, 5819, 8720 | 0 | 1.3 / 1.9 / 2.5 | 16.55 / 16.96 / 33.3 | 0, 0 | 24.3 / 40.4 / 58.8 | no: the processor was busy during the run, the processor was very busy for a second |
| 2 again 1 | 500 | drag | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.01 / 33.34 / 1 | 1651 | 0 | 1.2 / 1.9 / 2.1 | 16.56 / 17.01 / 33.32 | 0, 0 | 41.8 / 38.3 / 48.5 | no: the processor was busy just before, the processor was busy during the run |
| 2 again 2 | 500 | drag | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.93 / 17.07 / 0 | | 0 | 1.2 / 1.9 / 2.3 | 16.56 / 16.97 / 17.14 | 0, 0 | 43.5 / 36.6 / 40.9 | no: the processor was busy just before, the processor was busy during the run |
| 2 again 3 | 500 | drag | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.99 / 17.13 / 0 | | 0 | 1.2 / 1.8 / 2.6 | 16.55 / 16.97 / 31.48 | 0, 0 | 36.8 / 36 / 45.1 | no: the processor was busy just before, the processor was busy during the run |
| 2 again 4 | 500 | drag | 16.7 / 17 / 17.1 / 0 | 16.67 / 17 / 17.1 / 0 | | 0 | 1 / 1.7 / 2.1 | 15.01 / 15.54 / 15.89 | 0, 0 | 37.8 / 40.1 / 51.6 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 2 | 500 | drag and pan | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.91 / 17.13 / 0 | | 0 | 1.5 / 2.5 / 2.8 | 16.53 / 16.91 / 17.44 | 0, 0 | 34.3 / 39.6 / 42.7 | no: the processor was busy just before, the processor was busy during the run |
| 2 again 1 | 500 | drag and pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.99 / 17.15 / 0 | | 0 | 1.4 / 2.4 / 2.7 | 14.78 / 15.43 / 15.53 | 0, 0 | 38.1 / 39.6 / 45 | no: the processor was busy just before, the processor was busy during the run |
| 2 again 2 | 500 | drag and pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.99 / 33.33 / 1 | 1784 | 0 | 1.4 / 2.5 / 3 | 16.56 / 16.97 / 33.37 | 0, 0 | 44.9 / 45.3 / 52.4 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 2 again 3 | 500 | drag and pan | 16.7 / 17 / 17.5 / 0 | 16.67 / 17.03 / 33.4 / 1 | 1801 | 0 | 1.5 / 2.6 / 3.4 | 16.53 / 17.03 / 33.34 | 0, 0 | 55.8 / 45.4 / 52.2 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 2 again 4 | 500 | drag and pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 17 / 17.1 / 0 | | 0 | 1.5 / 2.6 / 2.8 | 14.83 / 15.47 / 15.55 | 0, 0 | 47 / 45.9 / 52 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 | | a square without the canvas | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.03 / 33.38 / 1 | 1917 | 0 | | | | 45.2 / 45.5 / 50.4 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 1 | | a square without the canvas | 16.7 / 17 / 17.4 / 0 | 16.67 / 17.01 / 33.36 / 1 | 1884 | 0 | | | | 47.2 / 45.1 / 49.6 | no: the processor was busy just before, the processor was busy during the run |
| 3 again 2 | | a square without the canvas | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.02 / 33.41 / 1 | 1917 | 0 | | | | 40.3 / 48.2 / 57.3 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 3 | | a square without the canvas | 16.7 / 17 / 17.2 / 0 | 16.67 / 17 / 17.14 / 0 | | 0 | | | | 47 / 49.5 / 58 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 4 | | a square without the canvas | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.98 / 17.11 / 0 | | 0 | | | | 45.2 / 50.2 / 58.7 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 | 500 | pan with nothing drawn | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.05 / 33.24 / 1 | 1884 | 0 | 0.5 / 1.3 / 1.7 | 0 / 0.03 / 0.24 | 0, 0 | 46.7 / 49.7 / 54 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 1 | 500 | pan with nothing drawn | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.02 / 33.32 / 1 | 1767 | 0 | 0.6 / 1.5 / 1.8 | 0 / 0.03 / 0.27 | 0, 0 | 52 / 51.3 / 56.2 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 2 | 500 | pan with nothing drawn | 16.7 / 17.6 / 20.1 / 0 | 16.67 / 17.92 / 33.36 / 1 | 1784 | 0 | 0.6 / 1.5 / 2.1 | 0 / 0.1 / 0.95 | 0, 0 | 54.3 / 47.6 / 56 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 3 | 500 | pan with nothing drawn | 16.7 / 17.1 / 17.4 / 0 | 16.67 / 17.03 / 33.36 / 1 | 1801 | 0 | 0.6 / 1.5 / 2 | 0 / 0.11 / 0.74 | 0, 0 | 46.8 / 36.6 / 49.4 | no: the processor was busy just before, the processor was busy during the run |
| 3 again 4 | 500 | pan with nothing drawn | 16.7 / 17.1 / 17.3 / 0 | 16.67 / 17 / 17.3 / 0 | | 0 | 0.6 / 1.5 / 2.1 | 0 / 0.24 / 27.5 | 0, 0 | 33.9 / 29.9 / 35.9 | no: the processor was busy just before, the processor was busy during the run |
| 3 | 500 | pan | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.01 / 17.1 / 0 | | 0 | 1.5 / 2.5 / 2.9 | 16.57 / 17.08 / 17.17 | 0, 0 | 37.7 / 26.3 / 35.4 | no: the processor was busy just before, the processor was busy during the run |
| 3 again 1 | 500 | pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.02 / 33.35 / 1 | 1784 | 0 | 1.5 / 2.5 / 3.3 | 16.56 / 16.97 / 33.3 | 0, 0 | 43.5 / 44.4 / 54.9 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 2 | 500 | pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.04 / 33.39 / 1 | 1784 | 0 | 1.5 / 2.5 / 2.9 | 16.56 / 17.02 / 33.04 | 0, 0 | 48.8 / 39.3 / 43.9 | no: the processor was busy just before, the processor was busy during the run |
| 3 again 3 | 500 | pan | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.15 / 33.33 / 2 | 1801, 2101 | 0 | 1.5 / 2.3 / 2.9 | 16.57 / 17 / 33.53 | 0, 0 | 37.8 / 39.3 / 46.2 | no: the processor was busy just before, the processor was busy during the run |
| 3 again 4 | 500 | pan | 16.7 / 17 / 17.9 / 0 | 16.67 / 17.03 / 33.35 / 1 | 1784 | 0 | 1.4 / 2.4 / 2.7 | 16.54 / 16.95 / 33.31 | 0, 0 | 41.3 / 43.4 / 50.9 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 | 500 | pan from afar | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 33.38 / 33.66 / 25 | 1667, 2734, 2901, 3085, 3451, 4168, 4385, 4485, 4602, 4702, 5152, 5185, 5252, 5369, 5653, 6386, 7386, 7470, 7586, 7736, 8253, 8387, 8520, 8570, 9187 | 0 | 1.8 / 3 / 3.5 | 0.34 / 16.97 / 33.54 | 0, 0 | 37.3 / 40.8 / 51 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 1 | 500 | pan from afar | 16.7 / 17 / 17.2 / 0 | 16.67 / 33.37 / 33.39 / 25 | 1717, 2734, 2901, 3084, 3451, 4168, 4385, 4485, 4602, 4702, 5152, 5252, 5368, 5652, 6386, 7386, 7469, 7586, 7736, 8253, 8386, 8470, 8520, 8570, 9187 | 0 | 1.8 / 2.9 / 3.2 | 0.36 / 16.92 / 33.07 | 0, 0 | 38.9 / 41.9 / 54.4 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 2 | 500 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.67 / 33.36 / 33.67 / 26 | 1667, 2734, 2901, 3085, 4168, 4385, 4485, 4552, 4602, 4719, 5152, 5185, 5252, 5369, 5652, 6086, 6386, 7386, 7470, 7586, 7736, 8253, 8387, 8520, 8570, 9187 | 0 | 1.8 / 2.9 / 3.1 | 0.33 / 16.95 / 33.32 | 0, 0 | 39.6 / 40.1 / 45.2 | no: the processor was busy just before, the processor was busy during the run |
| 3 again 3 | 500 | pan from afar | 16.7 / 17.1 / 17.1 / 0 | 16.67 / 33.35 / 33.44 / 24 | 1667, 2734, 2901, 3084, 3451, 4168, 4385, 4485, 4602, 4702, 5152, 5252, 5368, 5652, 6402, 7386, 7469, 7586, 7736, 8253, 8386, 8520, 8570, 9187 | 0 | 1.7 / 2.8 / 3.3 | 0.33 / 16.91 / 33.16 | 0, 0 | 43.4 / 40.9 / 47.3 | no: the processor was busy just before, the processor was busy during the run |
| 3 again 4 | 500 | pan from afar | 16.7 / 17 / 17.2 / 0 | 16.67 / 33.35 / 33.8 / 22 | 1684, 2901, 3085, 3451, 4168, 4385, 4485, 4602, 4702, 5152, 5252, 5369, 5652, 6086, 6386, 7486, 7586, 8253, 8387, 8520, 8570, 9187 | 0 | 1.7 / 2.9 / 3 | 0.38 / 16.94 / 33.14 | 0, 0 | 45.6 / 43.9 / 53.7 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 | 500 | zoom | 16.7 / 16.9 / 17.3 / 0 | 16.67 / 16.85 / 33.34 / 1 | 1934 | 0 | 1.5 / 3.5 / 3.9 | 16.5 / 16.97 / 33.29 | 603, 22 | 43.5 / 40.6 / 50.3 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 1 | 500 | zoom | 16.7 / 16.8 / 17 / 0 | 16.67 / 16.77 / 17.02 / 0 | | 0 | 1.3 / 3 / 3.5 | 16.53 / 16.89 / 17.08 | 603, 22 | 51.3 / 43.6 / 53.4 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 2 | 500 | zoom | 16.7 / 16.8 / 17 / 0 | 16.67 / 16.76 / 33.33 / 1 | 1934 | 0 | 1.5 / 3.3 / 4.9 | 16.51 / 16.88 / 33.32 | 603, 22 | 39.6 / 39.1 / 51.7 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 3 | 500 | zoom | 16.7 / 17 / 17.3 / 0 | 16.67 / 17 / 17.2 / 0 | | 0 | 1.5 / 3.3 / 4 | 13.34 / 15.34 / 22.72 | 603, 22 | 34.2 / 41.7 / 49.8 | no: the processor was busy just before, the processor was busy during the run |
| 3 again 4 | 500 | zoom | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.02 / 33.37 / 1 | 1934 | 0 | 1.2 / 3.1 / 5.2 | 16.52 / 16.96 / 33.21 | 603, 22 | 45.4 / 41 / 47.1 | no: the processor was busy just before, the processor was busy during the run |
| 3 | 500 | drag | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.08 / 33.25 / 3 | 1601, 6102, 7853 | 0 | 1.3 / 1.9 / 2.3 | 16.56 / 16.99 / 33.54 | 0, 0 | 46.9 / 41.7 / 48.8 | no: the processor was busy just before, the processor was busy during the run |
| 3 again 1 | 500 | drag | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.98 / 17.07 / 0 | | 0 | 1.3 / 1.9 / 2.1 | 16.56 / 16.91 / 17.02 | 0, 0 | 43.1 / 39.3 / 48.2 | no: the processor was busy just before, the processor was busy during the run |
| 3 again 2 | 500 | drag | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.02 / 33.38 / 1 | 1684 | 0 | 1.3 / 2 / 2.2 | 16.56 / 16.93 / 33.23 | 0, 0 | 36.2 / 39.6 / 47 | no: the processor was busy just before, the processor was busy during the run |
| 3 again 3 | 500 | drag | 16.7 / 17 / 17.1 / 0 | 16.67 / 17 / 33.32 / 1 | 1634 | 0 | 1.3 / 1.9 / 2.1 | 16.56 / 17.03 / 33.13 | 0, 0 | 36.8 / 37.7 / 51.6 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 4 | 500 | drag | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.01 / 33.36 / 1 | 1667 | 0 | 1.2 / 1.7 / 2.2 | 16.55 / 16.95 / 33.29 | 0, 0 | 42.3 / 40.7 / 47.1 | no: the processor was busy just before, the processor was busy during the run |
| 3 | 500 | drag and pan | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.13 / 33.38 / 3 | 1801, 4435, 8870 | 0 | 1.5 / 2.5 / 2.8 | 16.54 / 17.06 / 33.33 | 0, 0 | 43.2 / 43.1 / 52 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 1 | 500 | drag and pan | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.95 / 17.1 / 0 | | 0 | 1.5 / 2.6 / 3.2 | 14.78 / 15.48 / 16.21 | 0, 0 | 43.1 / 41.3 / 53.1 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 2 | 500 | drag and pan | 16.7 / 17 / 17.3 / 0 | 16.67 / 17.03 / 33.3 / 1 | 1801 | 0 | 1.5 / 2.5 / 3 | 16.56 / 17 / 33.33 | 0, 0 | 40.6 / 41.6 / 47.9 | no: the processor was busy just before, the processor was busy during the run |
| 3 again 3 | 500 | drag and pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.04 / 33.34 / 1 | 1784 | 0 | 1.5 / 2.7 / 3 | 16.55 / 16.95 / 33.12 | 0, 0 | 37.5 / 40.2 / 50.6 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |
| 3 again 4 | 500 | drag and pan | 16.7 / 17 / 17.3 / 0 | 16.67 / 17.06 / 33.32 / 2 | 1784, 5836 | 0 | 1.5 / 2.5 / 2.7 | 16.55 / 17.06 / 33.34 | 0, 0 | 45.4 / 41.4 / 46.1 | no: the processor was busy just before, the processor was busy during the run |
| 4 | | a square without the canvas | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.05 / 33.34 / 1 | 1934 | 0 | | | | 43.6 / 21.9 / 44.3 | no: the processor was busy just before |
| 4 again 1 | | a square without the canvas | 16.7 / 17 / 17.2 / 0 | 16.67 / 17 / 17.13 / 0 | | 0 | | | | 28.1 / 27.7 / 47.3 | no: the processor was busy just before, the processor was busy during the run |
| 4 again 2 | | a square without the canvas | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.07 / 33.25 / 1 | 1917 | 0 | | | | 51.6 / 46.1 / 55 | no: the processor was busy just before, the processor was busy during the run, the processor was very busy for a second |

## Tries

Runs of 10 seconds with 500 steps to find out what session 4 meant, not by the rule for runs that count. The code for
them is not in the repository. The page was on time in the first six, and was not looked at in the others.

| Set | Path | The card was | Long ones on the screen | At, in ms from the start |
| --- | --- | --- | --- | --- |
| 1 | pan from afar | asked | 0 | |
| 1 | pan from afar | not asked | 0 | |
| 1 | pan from afar | not asked, 6 new texts per frame instead of 24 | 0 | |
| 1 | pan from afar | asked | 0 | |
| 1 | pan from afar | not asked | 0 | |
| 1 | pan from afar | not asked, 6 new texts per frame instead of 24 | 0 | |
| 2 | pan | asked | 3 | 2118, 2168, 8670 |
| 2 | pan from afar | asked | 24 | 2234, 2734, 2901, 3085, 3451, 4168, 4385, 4485, 4602, 4702, 5152, 5252, 5369, 5652, 6386, 7386, 7470, 7586, 7736, 8253, 8387, 8520, 8570, 9187 |
| 2 | zoom | asked | 1 | 2167 |
| 2 | drag | asked | 2 | 2101, 4769 |
| 2 | pan | not asked | 1 | 2118 |
| 2 | pan from afar | not asked | 0 | |
| 2 | zoom | not asked | 1 | 2351 |
| 2 | drag | not asked | 0 | |
| 2 | pan | asked | 1 | 2301 |
| 2 | pan from afar | asked | 27 | 2201, 2734, 2901, 3085, 3451, 4168, 4385, 4485, 4519, 4602, 4702, 5152, 5252, 5385, 5535, 5652, 6386, 7386, 7470, 7587, 7736, 8253, 8320, 8387, 8520, 8570 and one more |
| 2 | zoom | asked | 2 | 2217, 3801 |
| 2 | drag | asked | 3 | 2134, 2951, 5202 |
| 2 | pan | not asked | 2 | 2151, 4302 |
| 2 | pan from afar | not asked | 0 | |
| 2 | zoom | not asked | 3 | 2401, 4202, 4885 |
| 2 | drag | not asked | 0 | |
| 3 | a square without the canvas | not asked, 2.5 s between opening and start | 0 | |
| 3 | pan | not asked, 2.5 s between opening and start | 0 | |
| 3 | a square without the canvas | not asked, 9.5 s between opening and start | 0 | |
| 3 | pan | not asked, 9.5 s between opening and start | 0 | |
| 3 | a square without the canvas | not asked, 2.5 s between opening and start | 0 | |
| 3 | pan | not asked, 2.5 s between opening and start | 0 | |
| 3 | a square without the canvas | not asked, 9.5 s between opening and start | 0 | |
| 3 | pan | not asked, 9.5 s between opening and start | 0 | |
| 3 | a square without the canvas | not asked, 2.5 s between opening and start | 0 | |
| 3 | pan | not asked, 2.5 s between opening and start | 0 | |
| 3 | a square without the canvas | not asked, 9.5 s between opening and start | 0 | |
| 3 | pan | not asked, 9.5 s between opening and start | 0 | |
| 3 | a square without the canvas | not asked, 2.5 s between opening and start | 0 | |
| 3 | pan | not asked, 2.5 s between opening and start | 2 | 2451, 4252 |
| 3 | a square without the canvas | not asked, 9.5 s between opening and start | 0 | |
| 3 | pan | not asked, 9.5 s between opening and start | 0 | |

## Session 5

The same without asking the card. The script reported three failed cases: the two for lost frames, and one that looked
for the square over the still graph, which was not to be run. That case is corrected, and the runs were not made again.

| Round | Steps | Path | Page: middle / slowest 1% / longest in ms / long frames | Screen: the same | Long ones on the screen, ms from the start | Dropped by the browser | Work: middle / slowest 1% / longest in ms | Most texts missing, frames in a row | Others on the processor in %: before / during / busiest second | Counts |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | | a square without the canvas | 16.7 / 17 / 17.2 / 0 | 16.67 / 17 / 17.26 / 0 | | 0 | | | 21.4 / 22.2 / 28.9 | yes |
| 1 | 500 | pan with nothing drawn | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.97 / 33.35 / 1 | 1884 | 0 | 0.5 / 1.5 / 1.7 | 0, 0 | 22.9 / 37.4 / 53.3 | no: the processor was busy during the run, the processor was very busy for a second |
| 1 again 1 | 500 | pan with nothing drawn | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.99 / 33.36 / 1 | 1867 | 0 | 0.6 / 1.7 / 2.3 | 0, 0 | 32.2 / 23.7 / 38.2 | no: the processor was busy just before |
| 1 again 2 | 500 | pan with nothing drawn | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.89 / 17.06 / 0 | | 0 | 0.6 / 1.5 / 1.9 | 0, 0 | 21.1 / 23 / 30.1 | yes |
| 1 | 500 | pan | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.93 / 17.03 / 0 | | 0 | 1.4 / 2.4 / 2.6 | 0, 0 | 29.6 / 21.8 / 34.9 | no: the processor was busy just before |
| 1 again 1 | 500 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.99 / 17.08 / 0 | | 0 | 1.4 / 2.5 / 2.8 | 0, 0 | 18.7 / 25.9 / 38.5 | no: the processor was busy during the run |
| 1 again 2 | 500 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.01 / 33.26 / 1 | 1934 | 0 | 1.4 / 2.3 / 3 | 0, 0 | 15.6 / 22.5 / 30.3 | yes |
| 1 | 500 | pan from afar | 16.7 / 17 / 19.8 / 0 | 16.67 / 17.04 / 19.83 / 0 | | 0 | 1.7 / 2.9 / 3.3 | 0, 0 | 24.9 / 17.8 / 29.7 | yes |
| 1 | 500 | zoom | 16.7 / 17 / 17.2 / 0 | 16.68 / 17.02 / 17.17 / 0 | | 0 | 1.4 / 3.4 / 6.4 | 603, 22 | 16.9 / 13 / 25.9 | yes |
| 1 | 500 | drag | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.95 / 17.11 / 0 | | 0 | 1.2 / 1.6 / 2 | 0, 0 | 13.6 / 13.5 / 29.2 | yes |
| 1 | 500 | drag and pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.98 / 17.17 / 0 | | 0 | 1.5 / 2.5 / 2.9 | 0, 0 | 15.8 / 13.6 / 30 | yes |
| 2 | | a square without the canvas | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.89 / 33.36 / 1 | 1917 | 0 | | | 14 / 11.1 / 21.9 | yes |
| 2 | 500 | pan with nothing drawn | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.93 / 17.15 / 0 | | 0 | 0.4 / 1.1 / 1.5 | 0, 0 | 13 / 8.9 / 12.9 | yes |
| 2 | 500 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.98 / 17.26 / 0 | | 0 | 1.2 / 2.2 / 2.5 | 0, 0 | 7.1 / 11 / 15.2 | yes |
| 2 | 500 | pan from afar | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.94 / 17.08 / 0 | | 0 | 1.2 / 2.3 / 2.6 | 0, 0 | 9.7 / 11.7 / 21.3 | yes |
| 2 | 500 | zoom | 16.7 / 17 / 17 / 0 | 16.67 / 16.88 / 17.04 / 0 | | 0 | 1.2 / 2.7 / 4.3 | 603, 22 | 6.1 / 10.1 / 19.4 | yes |
| 2 | 500 | drag | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.98 / 17.07 / 0 | | 0 | 1.2 / 1.7 / 1.9 | 0, 0 | 6.7 / 9.5 / 18.1 | yes |
| 2 | 500 | drag and pan | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.92 / 17.05 / 0 | | 0 | 1.3 / 2.3 / 2.7 | 0, 0 | 5.3 / 11.6 / 23.5 | yes |
| 3 | | a square without the canvas | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.94 / 17.08 / 0 | | 0 | | | 10.8 / 9.8 / 21.1 | yes |
| 3 | 500 | pan with nothing drawn | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.96 / 17.15 / 0 | | 0 | 0.5 / 1.3 / 1.6 | 0, 0 | 12.3 / 8.9 / 14.9 | yes |
| 3 | 500 | pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.96 / 17.04 / 0 | | 0 | 1.3 / 2.2 / 2.5 | 0, 0 | 13.6 / 7.8 / 13.6 | yes |
| 3 | 500 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.68 / 16.99 / 17.1 / 0 | | 0 | 1.6 / 2.7 / 3.2 | 0, 0 | 6.5 / 13.9 / 26.6 | yes |
| 3 | 500 | zoom | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.98 / 17.04 / 0 | | 0 | 1.3 / 3.1 / 3.7 | 603, 22 | 9.3 / 8.8 / 19.9 | yes |
| 3 | 500 | drag | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.98 / 17.07 / 0 | | 0 | 1.2 / 1.9 / 2.6 | 0, 0 | 24.4 / 11.1 / 20.4 | yes |
| 3 | 500 | drag and pan | 16.7 / 17 / 17.8 / 0 | 16.67 / 16.99 / 17.66 / 0 | | 0 | 1.3 / 2.2 / 2.5 | 0, 0 | 18.4 / 8.9 / 14.2 | yes |
| 4 | | a square without the canvas | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.97 / 17.08 / 0 | | 0 | | | 11.7 / 9.9 / 14.1 | yes |
| 4 | 500 | pan with nothing drawn | 16.7 / 17 / 17 / 0 | 16.67 / 16.96 / 17.02 / 0 | | 0 | 0.4 / 1.2 / 1.5 | 0, 0 | 8.6 / 10 / 25.5 | yes |
| 4 | 500 | pan | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.87 / 17.03 / 0 | | 0 | 1.3 / 2.3 / 2.4 | 0, 0 | 22.9 / 10.1 / 19.6 | yes |
| 4 | 500 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.98 / 17.07 / 0 | | 0 | 1.6 / 2.7 / 3.4 | 0, 0 | 20.5 / 9.1 / 16.3 | yes |
| 4 | 500 | zoom | 16.7 / 16.9 / 17 / 0 | 16.67 / 16.94 / 17.04 / 0 | | 0 | 1.3 / 3 / 3.6 | 603, 22 | 12.7 / 9.2 / 18 | yes |
| 4 | 500 | drag | 16.7 / 17 / 17.1 / 0 | 16.67 / 17.01 / 33.28 / 3 | 1851, 7269, 9404 | 0 | 1.2 / 1.8 / 2.1 | 0, 0 | 10.1 / 8.6 / 14.3 | yes |
| 4 | 500 | drag and pan | 16.7 / 16.9 / 17.1 / 0 | 16.67 / 16.93 / 17.11 / 0 | | 0 | 1.3 / 2.4 / 2.7 | 0, 0 | 7 / 12.6 / 24.2 | yes |
| 5 | | a square without the canvas | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.99 / 17.12 / 0 | | 0 | | | 8 / 8.4 / 14.6 | yes |
| 5 | 500 | pan with nothing drawn | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.04 / 17.11 / 0 | | 0 | 0.5 / 1.3 / 1.7 | 0, 0 | 8.3 / 11.3 / 21.9 | yes |
| 5 | 500 | pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.97 / 17.04 / 0 | | 0 | 1.3 / 2.3 / 2.8 | 0, 0 | 6.2 / 9.9 / 24.4 | yes |
| 5 | 500 | pan from afar | 16.7 / 17.1 / 17.2 / 0 | 16.67 / 17.06 / 17.22 / 0 | | 0 | 1.2 / 2.2 / 2.4 | 0, 0 | 10.6 / 11 / 25.9 | yes |
| 5 | 500 | zoom | 16.7 / 17 / 17.3 / 0 | 16.67 / 17.01 / 17.32 / 0 | | 0 | 1.2 / 2.7 / 4.6 | 603, 22 | 6.1 / 9.3 / 18.3 | yes |
| 5 | 500 | drag | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.97 / 17.04 / 0 | | 0 | 1.2 / 1.6 / 1.9 | 0, 0 | 6 / 8.7 / 14.2 | yes |
| 5 | 500 | drag and pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.98 / 17.03 / 0 | | 0 | 1.3 / 2.4 / 3.6 | 0, 0 | 17.5 / 11 / 22.7 | yes |

## Runs of the reviews

Two reviewers ran the same measuring code by hand on the same PC, with a shorter plan and without asking the card. These
runs are not in the tables of the answer.

The review of S0-04 made four rounds with one try each on 2026-12-27, on commit 8f86d4bfe. All 12 runs count.

| Round | Steps | Path | Page: middle / slowest 1% / longest in ms / long frames | Screen: the same | Long ones on the screen, ms from the start | Dropped by the browser | Work: middle / slowest 1% / longest in ms | Most texts missing, frames in a row | Others on the processor in %: before / during / busiest second | Counts |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | | a square without the canvas | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.97 / 17.16 / 0 | | 0 | | | 18.8 / 14.8 / 37.2 | yes |
| 1 | 500 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.98 / 17.1 / 0 | | 0 | 1.6 / 2.6 / 3.3 | 0, 0 | 12.6 / 14 / 24.6 | yes |
| 1 | 500 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.99 / 17.13 / 0 | | 0 | 1 / 1.9 / 2.2 | 0, 0 | 21.4 / 12.9 / 18.8 | yes |
| 2 | | a square without the canvas | 16.7 / 17.1 / 17.3 / 0 | 16.67 / 17.08 / 17.25 / 0 | | 0 | | | 13.2 / 14.2 / 22.2 | yes |
| 2 | 500 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.67 / 17 / 17.13 / 0 | | 0 | 1.5 / 2.6 / 3.1 | 0, 0 | 9.8 / 14.4 / 31.3 | yes |
| 2 | 500 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 17.01 / 17.13 / 0 | | 0 | 1.3 / 2.3 / 2.6 | 0, 0 | 11.4 / 14.2 / 25.2 | yes |
| 3 | | a square without the canvas | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.98 / 17.13 / 0 | | 0 | | | 11.1 / 13.2 / 21 | yes |
| 3 | 500 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.97 / 17.06 / 0 | | 0 | 1.3 / 2.1 / 2.3 | 0, 0 | 18.9 / 13.2 / 21.2 | yes |
| 3 | 500 | pan | 16.7 / 17 / 17.2 / 0 | 16.67 / 16.98 / 17.18 / 0 | | 0 | 1.3 / 2.4 / 2.6 | 0, 0 | 19.4 / 12.3 / 26.1 | yes |
| 4 | | a square without the canvas | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.95 / 17.12 / 0 | | 0 | | | 17 / 17.2 / 24.8 | yes |
| 4 | 500 | pan from afar | 16.7 / 17 / 17.1 / 0 | 16.67 / 33.37 / 33.39 / 19 | 2001, 2734, 2901, 3085, 4152, 4485, 5002, 5102, 5185, 5385, 5569, 5652, 6086, 6402, 8403, 8470, 9170, 9270, 9504 | 0 | 1.3 / 2.2 / 2.7 | 0, 0 | 17.2 / 22 / 31.2 | yes |
| 4 | 500 | pan | 16.7 / 17 / 17.1 / 0 | 16.67 / 16.97 / 17.02 / 0 | | 0 | 1.3 / 2.3 / 2.6 | 0, 0 | 16.4 / 16 / 23.6 | yes |

The review of S0-03 made up to five rounds with at most two tries each on 2026-12-26, on commit bbadce180. Only 5 of its 27
runs count, because the PC was in use. Only the long frames on the screen are known, run by run. **Bold** ones count. The
page had no long frame in any of them.

| Path | Long ones on the screen |
| --- | --- |
| a square without the canvas | **0**, **1**, 1, **2**, 1, 1, 1, 0 |
| pan | **0**, 0, **5**, 4, 0, 0, 0, 1, 0 |
| pan from afar | 21, 43, 25, 43, 24, 29, 6, 0, 44, 2 |

## Which part of the way was late

For each late picture on the screen, the script compares every part of its way with the usual time of that part in the
same run. It does so since session 4. *Drawing* means that the time from when the browser began to draw the window until
it was drawn was 13 to 19 ms longer than usual. *Not begun* means that no part was longer, but no picture was begun for the
refresh before. No other part was ever the late one. The two starts before session 4 are not in this table.

| Runs | Path | Runs with it | Drawing | Not begun |
| --- | --- | --- | --- | --- |
| Session 4 | a square without the canvas | 7 of 15 | 0 | 8 |
| Session 4 | pan with nothing drawn | 5 of 11 | 0 | 5 |
| Session 4 | pan | 7 of 11 | 0 | 10 |
| Session 4 | pan from afar | 8 of 8 | 123 | 82 |
| Session 4 | zoom | 3 of 7 | 0 | 3 |
| Session 4 | drag | 6 of 11 | 0 | 10 |
| Session 4 | drag and pan | 7 of 11 | 0 | 13 |
| Session 5 | a square without the canvas | 1 of 5 | 0 | 1 |
| Session 5 | pan with nothing drawn | 2 of 7 | 0 | 2 |
| Session 5 | pan | 1 of 7 | 0 | 1 |
| Session 5 | pan from afar | 0 of 5 | 0 | 0 |
| Session 5 | zoom | 0 of 5 | 0 | 0 |
| Session 5 | drag | 1 of 5 | 0 | 3 |
| Session 5 | drag and pan | 0 of 5 | 0 | 0 |
| Review of S0-04 | a square without the canvas | 0 of 4 | 0 | 0 |
| Review of S0-04 | pan from afar | 1 of 4 | 4 | 15 |
| Review of S0-04 | pan | 0 of 4 | 0 | 0 |
