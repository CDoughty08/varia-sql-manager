# Every timed load

Written by the program, in the order in which they ran. [ANSWER.md](ANSWER.md) says what the columns mean and when a run
counts. Part *first* never counts. Processor times are in seconds. *Others* is how many of the 24 processors all other
programs kept busy, on average. *Differences* comes from the comparison with the source table after the load.

| Session | Run | Part, round | Load | Way | Rows per send | Seconds | Processor, writer | Processor, SQL Server | Others | Counts | Differences |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1 | first 1 | Narrow, clustered key | built in | all | 10.981 | 25.39 | 8.81 | 11.32 | no | none |
| 1 | 2 | ways 1 | Wide, clustered key | built in | all | 8.955 | 20.84 | 7.49 | 15.21 | no | none |
| 1 | 3 | ways 1 | Wide, clustered key | built in | all | 7.818 | 19.59 | 7.36 | 11.11 | no | none |
| 1 | 4 | ways 1 | Wide, clustered key | built in | all | 7.356 | 20.02 | 6.30 | 13.44 | no | none |
| 1 | 5 | ways 1 | Wide, clustered key | built in | all | 21.918 | 20.75 | 8.27 | 21.71 | no | none |
| 2 | 6 | first 1 | Narrow, clustered key | built in | all | 9.524 | 24.66 | 7.19 | 4.29 | no | none |
| 2 | 7 | ways 1 | Wide, clustered key | built in | all | 6.832 | 15.25 | 6.44 | 6.06 | no | none |
| 2 | 8 | ways 1 | Wide, clustered key | built in | all | 6.935 | 17.81 | 6.70 | 4.01 | yes | none |
| 2 | 9 | ways 1 | Wide, clustered key | bcp | all | 7.686 | 4.45 | 5.91 | 4.73 | yes | none |
| 2 | 10 | ways 1 | Wide, clustered key | extension | all | 6.604 | 18.66 | 6.28 | 9.73 | no | none |
| 2 | 11 | ways 1 | Wide, clustered key | extension | all | 10.034 | 18.14 | 7.05 | 17.53 | no | none |
| 3 | 12 | first 1 | Narrow, clustered key | built in | all | 9.400 | 20.78 | 7.19 | 4.40 | no | none |
| 3 | 13 | ways 1 | Wide, clustered key | extension | all | 6.671 | 15.70 | 6.26 | 4.28 | yes | none |
| 3 | 14 | ways 1 | Wide, no index | built in | all | 5.530 | 17.39 | 5.84 | 3.87 | yes | none |
| 3 | 15 | ways 1 | Wide, no index | extension | all | 5.461 | 20.58 | 5.75 | 3.26 | yes | none |
| 3 | 16 | ways 1 | Wide, no index | bcp | all | 6.100 | 5.38 | 5.67 | 6.27 | no | none |
| 3 | 17 | ways 1 | Wide, no index | bcp | all | 5.760 | 5.45 | 6.12 | 7.46 | no | none |
| 3 | 18 | ways 1 | Wide, no index | bcp | all | 5.715 | 5.45 | 5.81 | 3.96 | yes | none |
| 3 | 19 | ways 1 | Narrow, clustered key | extension | all | 9.033 | 19.36 | 7.34 | 4.07 | yes | none |
| 3 | 20 | ways 1 | Narrow, clustered key | built in | all | 7.426 | 22.11 | 6.30 | 3.05 | yes | none |
| 3 | 21 | ways 1 | Narrow, clustered key | bcp | all | 8.772 | 3.16 | 7.52 | 3.72 | yes | none |
| 3 | 22 | ways 1 | Narrow, no index | bcp | all | 7.432 | 3.39 | 8.06 | 4.95 | yes | none |
| 3 | 23 | ways 1 | Narrow, no index | extension | all | 7.391 | 33.17 | 7.84 | 9.17 | no | none |
| 3 | 24 | ways 1 | Narrow, no index | extension | all | 6.439 | 33.44 | 7.00 | 4.62 | yes | none |
| 3 | 25 | ways 1 | Narrow, no index | built in | all | 7.216 | 23.58 | 7.95 | 3.06 | yes | none |
| 3 | 26 | ways 2 | Wide, clustered key | extension | all | 6.288 | 17.08 | 5.75 | 6.06 | no | none |
| 3 | 27 | ways 2 | Wide, clustered key | extension | all | 5.576 | 15.52 | 5.39 | 3.30 | yes | none |
| 3 | 28 | ways 2 | Wide, clustered key | bcp | all | 8.497 | 4.58 | 6.48 | 3.50 | yes | none |
| 3 | 29 | ways 2 | Wide, clustered key | built in | all | 5.531 | 16.03 | 4.95 | 3.75 | yes | none |
| 3 | 30 | ways 2 | Narrow, no index | bcp | all | 7.252 | 3.53 | 7.78 | 5.04 | yes | none |
| 3 | 31 | ways 2 | Narrow, no index | extension | all | 7.253 | 34.62 | 8.03 | 4.59 | yes | none |
| 3 | 32 | ways 2 | Narrow, no index | built in | all | 6.436 | 27.95 | 7.00 | 4.11 | yes | none |
| 3 | 33 | ways 2 | Narrow, clustered key | built in | all | 7.580 | 21.56 | 5.70 | 3.71 | yes | none |
| 3 | 34 | ways 2 | Narrow, clustered key | bcp | all | 8.631 | 3.00 | 7.97 | 3.89 | yes | none |
| 3 | 35 | ways 2 | Narrow, clustered key | extension | all | 7.465 | 23.00 | 5.75 | 6.03 | no | none |
| 3 | 36 | ways 2 | Narrow, clustered key | extension | all | 7.509 | 19.67 | 5.17 | 3.72 | yes | none |
| 3 | 37 | ways 2 | Wide, no index | extension | all | 5.506 | 16.98 | 5.94 | 3.15 | yes | none |
| 3 | 38 | ways 2 | Wide, no index | bcp | all | 5.514 | 4.39 | 6.00 | 3.73 | yes | none |
| 3 | 39 | ways 2 | Wide, no index | built in | all | 5.510 | 18.02 | 5.75 | 3.95 | yes | none |
| 3 | 40 | ways 3 | Narrow, no index | built in | all | 7.679 | 25.81 | 8.39 | 3.66 | yes | none |
| 3 | 41 | ways 3 | Narrow, no index | extension | all | 7.576 | 26.84 | 8.14 | 2.98 | yes | none |
| 3 | 42 | ways 3 | Narrow, no index | bcp | all | 7.709 | 2.72 | 8.05 | 3.93 | yes | none |
| 3 | 43 | ways 3 | Narrow, clustered key | built in | all | 7.282 | 19.61 | 6.28 | 4.02 | yes | none |
| 3 | 44 | ways 3 | Narrow, clustered key | bcp | all | 6.425 | 2.45 | 6.56 | 2.92 | yes | none |
| 3 | 45 | ways 3 | Narrow, clustered key | extension | all | 7.464 | 18.27 | 5.75 | 2.92 | yes | none |
| 3 | 46 | ways 3 | Wide, clustered key | bcp | all | 6.820 | 4.02 | 6.27 | 3.35 | yes | none |
| 3 | 47 | ways 3 | Wide, clustered key | built in | all | 5.608 | 15.97 | 5.47 | 2.38 | yes | none |
| 3 | 48 | ways 3 | Wide, clustered key | extension | all | 5.473 | 14.28 | 5.22 | 3.31 | yes | none |
| 3 | 49 | ways 3 | Wide, no index | extension | all | 5.340 | 18.45 | 5.37 | 2.82 | yes | none |
| 3 | 50 | ways 3 | Wide, no index | built in | all | 5.371 | 18.47 | 5.77 | 3.30 | yes | none |
| 3 | 51 | ways 3 | Wide, no index | bcp | all | 5.428 | 4.36 | 5.72 | 2.69 | yes | none |
| 3 | 52 | ways 4 | Narrow, clustered key | bcp | all | 6.288 | 2.45 | 6.61 | 2.37 | yes | none |
| 3 | 53 | ways 4 | Narrow, clustered key | built in | all | 7.071 | 18.61 | 6.34 | 3.11 | yes | none |
| 3 | 54 | ways 4 | Narrow, clustered key | extension | all | 7.690 | 20.05 | 6.34 | 1.98 | yes | none |
| 3 | 55 | ways 4 | Wide, clustered key | extension | all | 5.567 | 13.45 | 5.36 | 3.74 | yes | none |
| 3 | 56 | ways 4 | Wide, clustered key | bcp | all | 6.742 | 4.23 | 6.36 | 2.63 | yes | none |
| 3 | 57 | ways 4 | Wide, clustered key | built in | all | 5.467 | 12.34 | 5.33 | 2.67 | yes | none |
| 3 | 58 | ways 4 | Wide, no index | bcp | all | 5.477 | 4.20 | 5.86 | 3.77 | yes | none |
| 3 | 59 | ways 4 | Wide, no index | extension | all | 5.299 | 19.44 | 5.66 | 2.64 | yes | none |
| 3 | 60 | ways 4 | Wide, no index | built in | all | 5.400 | 18.33 | 5.80 | 4.08 | yes | none |
| 3 | 61 | ways 4 | Narrow, no index | bcp | all | 7.611 | 2.67 | 8.00 | 4.30 | yes | none |
| 3 | 62 | ways 4 | Narrow, no index | built in | all | 7.603 | 29.08 | 7.86 | 3.73 | yes | none |
| 3 | 63 | ways 4 | Narrow, no index | extension | all | 7.563 | 28.30 | 7.95 | 4.01 | yes | none |
| 3 | 64 | ways 5 | Narrow, no index | extension | all | 7.518 | 27.61 | 7.86 | 3.03 | yes | none |
| 3 | 65 | ways 5 | Narrow, no index | built in | all | 7.502 | 27.19 | 7.92 | 4.08 | yes | none |
| 3 | 66 | ways 5 | Narrow, no index | bcp | all | 7.907 | 2.83 | 8.16 | 2.61 | yes | none |
| 3 | 67 | ways 5 | Wide, no index | bcp | all | 5.159 | 4.33 | 5.67 | 2.41 | yes | none |
| 3 | 68 | ways 5 | Wide, no index | built in | all | 5.381 | 19.44 | 5.72 | 3.86 | yes | none |
| 3 | 69 | ways 5 | Wide, no index | extension | all | 5.323 | 17.83 | 5.41 | 3.95 | yes | none |
| 3 | 70 | ways 5 | Narrow, clustered key | built in | all | 7.624 | 22.28 | 5.70 | 3.20 | yes | none |
| 3 | 71 | ways 5 | Narrow, clustered key | extension | all | 7.070 | 18.06 | 6.17 | 3.27 | yes | none |
| 3 | 72 | ways 5 | Narrow, clustered key | bcp | all | 6.409 | 2.44 | 6.62 | 2.68 | yes | none |
| 3 | 73 | ways 5 | Wide, clustered key | bcp | all | 6.812 | 4.09 | 5.53 | 3.09 | yes | none |
| 3 | 74 | ways 5 | Wide, clustered key | built in | all | 5.499 | 14.83 | 5.52 | 3.52 | yes | none |
| 3 | 75 | ways 5 | Wide, clustered key | extension | all | 4.982 | 14.16 | 4.95 | 2.36 | yes | none |
| 3 | 76 | sends 1 | Narrow, no index | built in | 10,000 | 8.511 | 24.45 | 8.61 | 2.86 | yes | none |
| 3 | 77 | sends 1 | Narrow, no index | built in | 100,000 | 7.525 | 25.19 | 7.92 | 3.27 | yes | none |
| 3 | 78 | sends 1 | Narrow, clustered key | built in | 10,000 | 8.712 | 18.20 | 6.33 | 3.83 | yes | none |
| 3 | 79 | sends 1 | Narrow, clustered key | built in | 100,000 | 7.511 | 19.84 | 6.05 | 2.44 | yes | none |
| 3 | 80 | sends 1 | Wide, clustered key | built in | 100,000 | 5.623 | 12.98 | 5.55 | 3.14 | yes | none |
| 3 | 81 | sends 1 | Wide, clustered key | built in | 10,000 | 5.860 | 14.75 | 5.72 | 2.81 | yes | none |
| 3 | 82 | sends 1 | Wide, no index | built in | 10,000 | 5.725 | 18.77 | 6.16 | 3.38 | yes | none |
| 3 | 83 | sends 1 | Wide, no index | built in | 100,000 | 5.358 | 19.03 | 5.59 | 3.13 | yes | none |
| 3 | 84 | sends 2 | Wide, no index | built in | 100,000 | 5.420 | 17.16 | 5.86 | 2.76 | yes | none |
| 3 | 85 | sends 2 | Wide, no index | built in | 10,000 | 5.694 | 19.00 | 6.11 | 2.67 | yes | none |
| 3 | 86 | sends 2 | Wide, clustered key | built in | 100,000 | 5.743 | 14.22 | 5.50 | 2.03 | yes | none |
| 3 | 87 | sends 2 | Wide, clustered key | built in | 10,000 | 6.094 | 14.28 | 6.09 | 3.93 | yes | none |
| 3 | 88 | sends 2 | Narrow, no index | built in | 100,000 | 7.683 | 27.25 | 8.27 | 3.00 | yes | none |
| 3 | 89 | sends 2 | Narrow, no index | built in | 10,000 | 8.417 | 27.67 | 8.55 | 2.85 | yes | none |
| 3 | 90 | sends 2 | Narrow, clustered key | built in | 100,000 | 7.367 | 17.69 | 6.34 | 3.50 | yes | none |
| 3 | 91 | sends 2 | Narrow, clustered key | built in | 10,000 | 8.930 | 19.16 | 7.63 | 2.63 | yes | none |
| 3 | 92 | sends 3 | Narrow, no index | built in | 10,000 | 8.214 | 24.94 | 8.28 | 3.36 | yes | none |
| 3 | 93 | sends 3 | Narrow, no index | built in | 100,000 | 7.416 | 20.47 | 7.88 | 2.91 | yes | none |
| 3 | 94 | sends 3 | Wide, no index | built in | 10,000 | 5.590 | 12.64 | 5.67 | 4.89 | yes | none |
| 3 | 95 | sends 3 | Wide, no index | built in | 100,000 | 5.379 | 19.70 | 5.69 | 2.64 | yes | none |
| 3 | 96 | sends 3 | Narrow, clustered key | built in | 10,000 | 8.707 | 20.92 | 7.28 | 3.48 | yes | none |
| 3 | 97 | sends 3 | Narrow, clustered key | built in | 100,000 | 7.888 | 19.08 | 6.22 | 3.24 | yes | none |
| 3 | 98 | sends 3 | Wide, clustered key | built in | 10,000 | 6.059 | 14.53 | 5.83 | 4.74 | yes | none |
| 3 | 99 | sends 3 | Wide, clustered key | built in | 100,000 | 5.828 | 13.30 | 5.75 | 3.92 | yes | none |

## The loads for the processor time

All from one session, after those above. *Call* is how the writer calls `SqlBulkCopy`. All rows went in one send.

| Run | Part, round | Load | Way | Call | Seconds | Processor, writer | Processor, SQL Server | Others | Counts | Differences |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | first 1 | Narrow, clustered key | built in | async | 9.751 | 20.41 | 7.52 | 4.83 | no | none |
| 2 | processor 1 | Wide, clustered key | built in | blocking | 6.599 | 1.83 | 6.17 | 4.43 | yes | none |
| 3 | processor 1 | Wide, clustered key | extension | blocking | 6.534 | 2.00 | 6.34 | 4.03 | yes | none |
| 4 | processor 1 | Wide, no index | extension | blocking | 5.805 | 2.27 | 6.28 | 4.37 | yes | none |
| 5 | processor 1 | Wide, no index | built in | blocking | 6.212 | 2.11 | 6.78 | 2.66 | yes | none |
| 6 | processor 1 | Narrow, clustered key | built in | blocking | 8.221 | 1.28 | 7.91 | 3.17 | yes | none |
| 7 | processor 1 | Narrow, clustered key | extension | blocking | 6.060 | 1.27 | 5.86 | 3.29 | yes | none |
| 8 | processor 1 | Narrow, no index | built in | blocking | 7.891 | 1.25 | 8.27 | 4.16 | yes | none |
| 9 | processor 1 | Narrow, no index | extension | blocking | 7.289 | 1.30 | 7.74 | 4.26 | yes | none |
| 10 | processor 2 | Narrow, clustered key | built in | blocking | 5.694 | 1.28 | 5.59 | 4.06 | yes | none |
| 11 | processor 2 | Narrow, clustered key | extension | blocking | 6.665 | 1.14 | 6.59 | 2.50 | yes | none |
| 12 | processor 2 | Wide, no index | extension | blocking | 5.626 | 2.22 | 6.08 | 4.01 | yes | none |
| 13 | processor 2 | Wide, no index | built in | blocking | 5.424 | 2.13 | 5.77 | 3.75 | yes | none |
| 14 | processor 2 | Wide, clustered key | extension | blocking | 6.377 | 2.22 | 6.17 | 2.84 | yes | none |
| 15 | processor 2 | Wide, clustered key | built in | blocking | 5.755 | 2.17 | 5.81 | 3.83 | yes | none |
| 16 | processor 2 | Narrow, no index | extension | blocking | 7.572 | 1.58 | 8.08 | 3.58 | yes | none |
| 17 | processor 2 | Narrow, no index | built in | blocking | 7.872 | 1.27 | 8.17 | 3.48 | yes | none |
| 18 | processor 3 | Narrow, clustered key | built in | blocking | 6.353 | 1.13 | 6.19 | 2.87 | yes | none |
| 19 | processor 3 | Narrow, clustered key | extension | blocking | 6.151 | 1.14 | 6.05 | 3.69 | yes | none |
| 20 | processor 3 | Wide, no index | built in | blocking | 5.483 | 1.91 | 5.80 | 3.18 | yes | none |
| 21 | processor 3 | Wide, no index | extension | blocking | 5.427 | 1.98 | 5.64 | 2.79 | yes | none |
| 22 | processor 3 | Wide, clustered key | extension | blocking | 6.124 | 2.06 | 5.80 | 2.73 | yes | none |
| 23 | processor 3 | Wide, clustered key | built in | blocking | 5.860 | 1.88 | 5.58 | 3.03 | yes | none |
| 24 | processor 3 | Narrow, no index | built in | blocking | 7.469 | 1.31 | 7.84 | 2.80 | yes | none |
| 25 | processor 3 | Narrow, no index | extension | blocking | 8.265 | 1.28 | 8.80 | 2.78 | yes | none |
| 26 | processor 4 | Wide, clustered key | extension | blocking | 5.803 | 2.08 | 5.53 | 3.24 | yes | none |
| 27 | processor 4 | Wide, clustered key | built in | blocking | 5.777 | 1.97 | 5.56 | 3.35 | yes | none |
| 28 | processor 4 | Narrow, clustered key | built in | blocking | 5.464 | 1.20 | 5.38 | 3.12 | yes | none |
| 29 | processor 4 | Narrow, clustered key | extension | blocking | 6.155 | 1.28 | 6.13 | 2.46 | yes | none |
| 30 | processor 4 | Wide, no index | built in | blocking | 5.628 | 1.94 | 5.92 | 3.26 | yes | none |
| 31 | processor 4 | Wide, no index | extension | blocking | 5.502 | 2.23 | 5.83 | 2.40 | yes | none |
| 32 | processor 4 | Narrow, no index | built in | blocking | 7.831 | 1.27 | 8.39 | 1.81 | yes | none |
| 33 | processor 4 | Narrow, no index | extension | blocking | 7.901 | 1.31 | 8.37 | 2.25 | yes | none |
| 34 | processor 5 | Wide, clustered key | extension | blocking | 6.030 | 2.06 | 5.75 | 2.95 | yes | none |
| 35 | processor 5 | Wide, clustered key | built in | blocking | 5.072 | 1.88 | 4.72 | 2.67 | yes | none |
| 36 | processor 5 | Narrow, no index | built in | blocking | 7.700 | 1.17 | 8.05 | 2.98 | yes | none |
| 37 | processor 5 | Narrow, no index | extension | blocking | 7.731 | 1.33 | 8.19 | 3.37 | yes | none |
| 38 | processor 5 | Narrow, clustered key | built in | blocking | 6.017 | 1.22 | 5.97 | 3.25 | yes | none |
| 39 | processor 5 | Narrow, clustered key | extension | blocking | 6.083 | 1.16 | 6.03 | 2.83 | yes | none |
| 40 | processor 5 | Wide, no index | extension | blocking | 5.837 | 2.38 | 5.95 | 2.11 | yes | none |
| 41 | processor 5 | Wide, no index | built in | blocking | 5.619 | 2.17 | 6.00 | 2.56 | yes | none |
| 42 | calls 1 | Narrow, clustered key | built in | async | 7.421 | 21.73 | 6.20 | 2.88 | yes | none |
| 43 | calls 1 | Narrow, clustered key | built in | async, no spinning | 6.179 | 5.13 | 5.97 | 2.84 | yes | none |
| 44 | calls 1 | Wide, clustered key | built in | async, no spinning | 5.398 | 5.06 | 5.25 | 2.74 | yes | none |
| 45 | calls 1 | Wide, clustered key | built in | async | 5.798 | 14.55 | 6.64 | 4.28 | yes | none |
| 46 | calls 1 | Narrow, no index | built in | async, no spinning | 7.627 | 6.16 | 8.22 | 2.86 | yes | none |
| 47 | calls 1 | Narrow, no index | built in | async | 7.456 | 27.47 | 7.83 | 3.79 | yes | none |
| 48 | calls 1 | Wide, no index | built in | async | 5.739 | 18.81 | 6.16 | 3.01 | yes | none |
| 49 | calls 1 | Wide, no index | built in | async, no spinning | 5.496 | 5.36 | 5.70 | 3.29 | yes | none |
| 50 | calls 2 | Wide, clustered key | built in | async | 5.816 | 15.64 | 5.56 | 3.08 | yes | none |
| 51 | calls 2 | Wide, clustered key | built in | async, no spinning | 5.623 | 4.88 | 5.44 | 3.30 | yes | none |
| 52 | calls 2 | Wide, no index | built in | async | 5.474 | 18.66 | 5.80 | 3.32 | yes | none |
| 53 | calls 2 | Wide, no index | built in | async, no spinning | 5.483 | 5.17 | 5.70 | 3.06 | yes | none |
| 54 | calls 2 | Narrow, clustered key | built in | async, no spinning | 5.962 | 4.94 | 5.84 | 3.10 | yes | none |
| 55 | calls 2 | Narrow, clustered key | built in | async | 7.184 | 18.06 | 6.33 | 3.67 | yes | none |
| 56 | calls 2 | Narrow, no index | built in | async | 7.742 | 29.25 | 8.14 | 2.77 | yes | none |
| 57 | calls 2 | Narrow, no index | built in | async, no spinning | 7.392 | 5.67 | 7.89 | 2.73 | yes | none |
| 58 | calls 3 | Wide, clustered key | built in | async | 5.708 | 12.52 | 5.44 | 2.37 | yes | none |
| 59 | calls 3 | Wide, clustered key | built in | async, no spinning | 5.832 | 5.00 | 5.67 | 1.74 | yes | none |
| 60 | calls 3 | Narrow, no index | built in | async, no spinning | 7.199 | 5.47 | 7.59 | 3.12 | yes | none |
| 61 | calls 3 | Narrow, no index | built in | async | 7.734 | 25.28 | 8.25 | 3.01 | yes | none |
| 62 | calls 3 | Wide, no index | built in | async, no spinning | 5.640 | 4.91 | 5.97 | 3.65 | yes | none |
| 63 | calls 3 | Wide, no index | built in | async | 5.388 | 16.30 | 5.64 | 3.11 | yes | none |
| 64 | calls 3 | Narrow, clustered key | built in | async | 7.054 | 17.94 | 6.31 | 4.24 | yes | none |
| 65 | calls 3 | Narrow, clustered key | built in | async, no spinning | 6.485 | 4.78 | 5.78 | 4.72 | yes | none |
