# Every run

Milliseconds for each change, from the changed text, as [ANSWER.md](ANSWER.md) explains. *Graph ended* is not part of the 2 seconds. No run on the PC was left out.
For GitHub these are the first three runs of the workflow. Later ones have their numbers in its log.

| Run | Started, UTC | Cores busy before and after |
| --- | --- | --- |
| PC, run 1 | 2026-12-27, about 06:40 | not written down |
| PC, run 2 | 2026-12-27 06:56 | 13 % and 10 % |
| PC, run 3 | 2026-12-27 06:59 | 11 % and 13 % |
| PC, run 4 | 2026-12-27 08:31 | 11 % and 12 % |
| PC, run 5 | 2026-12-27 09:08 | 11 % and 18 % |
| GitHub, Windows, run 1 | 2026-12-27 07:05 | 3 % and 8 % |
| GitHub, Windows, run 2 | 2026-12-27 09:11 | 3 % and 4 % |
| GitHub, Windows, run 3 | 2026-12-27 09:22 | 3 % and 2 % |
| GitHub, Linux, run 1 | 2026-12-27 07:04 | 0 % and 0 % |
| GitHub, Linux, run 2 | 2026-12-27 09:11 | 0 % and 0 % |
| GitHub, Linux, run 3 | 2026-12-27 09:22 | 0 % and 0 % |

Run 1 is from before two small changes to the test, which touch nothing that is timed.

## A new compile process each time

PC, run 1:

| Changed | Compiler starts | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 47 | 613 | 48 | 34 | 90 | 831 | 864 |
| derive.Vat | 49 | 620 | 49 | 34 | 94 | 845 | 878 |
| derive.Country | 47 | 613 | 50 | 34 | 90 | 834 | 871 |
| derive.OrderDay | 47 | 619 | 48 | 42 | 90 | 846 | 883 |
| derive.Size | 48 | 628 | 50 | 35 | 100 | 861 | 896 |
| split.rejected | 49 | 611 | 51 | 44 | 91 | 846 | 882 |
| split.good | 46 | 604 | 58 | 35 | 90 | 833 | 866 |
| changed.high | 46 | 556 | 49 | 33 | 91 | 776 | 801 |
| rejects.path | 48 | 556 | 47 | 32 | 94 | 777 | 801 |
| save.high | 48 | 551 | 50 | 36 | 118 | 803 | 805 |
| derive.LineTotal | 52 | 635 | 51 | 35 | 90 | 862 | 887 |
| derive.Vat | 46 | 622 | 49 | 34 | 89 | 840 | 865 |
| derive.Country | 46 | 627 | 48 | 35 | 94 | 850 | 879 |
| derive.OrderDay | 51 | 613 | 53 | 36 | 90 | 843 | 872 |
| derive.Size | 49 | 630 | 50 | 35 | 93 | 856 | 885 |
| split.rejected | 49 | 614 | 47 | 32 | 89 | 831 | 860 |
| split.good | 45 | 611 | 52 | 36 | 92 | 837 | 862 |
| changed.high | 46 | 558 | 53 | 34 | 83 | 775 | 783 |
| rejects.path | 48 | 556 | 49 | 34 | 84 | 770 | 778 |
| save.high | 47 | 558 | 50 | 42 | 88 | 785 | 788 |

PC, run 2:

| Changed | Compiler starts | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 52 | 611 | 48 | 43 | 91 | 845 | 876 |
| derive.Vat | 49 | 602 | 49 | 45 | 90 | 835 | 868 |
| derive.Country | 47 | 607 | 49 | 42 | 91 | 836 | 871 |
| derive.OrderDay | 48 | 609 | 48 | 42 | 90 | 837 | 872 |
| derive.Size | 60 | 607 | 49 | 33 | 88 | 837 | 873 |
| split.rejected | 46 | 597 | 47 | 33 | 91 | 814 | 849 |
| split.good | 50 | 601 | 66 | 34 | 90 | 842 | 875 |
| changed.high | 52 | 551 | 49 | 43 | 93 | 788 | 814 |
| rejects.path | 50 | 567 | 50 | 32 | 90 | 789 | 813 |
| save.high | 47 | 540 | 48 | 41 | 111 | 787 | 789 |
| derive.LineTotal | 48 | 605 | 48 | 41 | 87 | 828 | 851 |
| derive.Vat | 47 | 617 | 50 | 34 | 91 | 839 | 862 |
| derive.Country | 55 | 614 | 47 | 42 | 91 | 849 | 878 |
| derive.OrderDay | 47 | 623 | 49 | 43 | 94 | 857 | 886 |
| derive.Size | 48 | 633 | 46 | 41 | 93 | 861 | 889 |
| split.rejected | 47 | 604 | 50 | 43 | 122 | 866 | 896 |
| split.good | 48 | 587 | 48 | 34 | 91 | 808 | 835 |
| changed.high | 49 | 553 | 49 | 42 | 81 | 774 | 782 |
| rejects.path | 46 | 553 | 49 | 41 | 80 | 769 | 776 |
| save.high | 49 | 562 | 50 | 32 | 92 | 785 | 788 |

PC, run 3:

| Changed | Compiler starts | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 48 | 611 | 50 | 42 | 90 | 842 | 875 |
| derive.Vat | 47 | 617 | 50 | 37 | 91 | 842 | 874 |
| derive.Country | 49 | 611 | 50 | 33 | 91 | 833 | 868 |
| derive.OrderDay | 49 | 610 | 47 | 32 | 87 | 825 | 859 |
| derive.Size | 46 | 605 | 51 | 44 | 90 | 836 | 871 |
| split.rejected | 48 | 617 | 49 | 42 | 91 | 847 | 881 |
| split.good | 49 | 610 | 58 | 36 | 90 | 842 | 875 |
| changed.high | 49 | 558 | 51 | 34 | 89 | 780 | 806 |
| rejects.path | 47 | 560 | 49 | 34 | 90 | 780 | 803 |
| save.high | 47 | 550 | 49 | 31 | 110 | 787 | 789 |
| derive.LineTotal | 46 | 600 | 47 | 42 | 88 | 824 | 847 |
| derive.Vat | 49 | 605 | 50 | 34 | 88 | 825 | 851 |
| derive.Country | 49 | 617 | 49 | 34 | 92 | 842 | 870 |
| derive.OrderDay | 47 | 611 | 51 | 43 | 89 | 841 | 869 |
| derive.Size | 47 | 618 | 49 | 42 | 90 | 846 | 875 |
| split.rejected | 46 | 602 | 46 | 41 | 91 | 827 | 857 |
| split.good | 47 | 601 | 51 | 43 | 88 | 830 | 857 |
| changed.high | 48 | 553 | 48 | 42 | 84 | 775 | 782 |
| rejects.path | 46 | 542 | 50 | 43 | 83 | 764 | 771 |
| save.high | 55 | 556 | 52 | 42 | 88 | 792 | 794 |

PC, run 4:

| Changed | Compiler starts | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 50 | 611 | 52 | 35 | 90 | 839 | 872 |
| derive.Vat | 50 | 611 | 52 | 34 | 89 | 835 | 868 |
| derive.Country | 47 | 606 | 50 | 43 | 93 | 839 | 875 |
| derive.OrderDay | 47 | 610 | 49 | 32 | 94 | 832 | 868 |
| derive.Size | 60 | 630 | 50 | 45 | 92 | 877 | 912 |
| split.rejected | 48 | 618 | 48 | 42 | 94 | 850 | 885 |
| split.good | 48 | 623 | 61 | 35 | 90 | 858 | 892 |
| changed.high | 49 | 558 | 52 | 35 | 93 | 787 | 813 |
| rejects.path | 50 | 564 | 51 | 43 | 91 | 798 | 823 |
| save.high | 47 | 565 | 49 | 33 | 110 | 804 | 808 |
| derive.LineTotal | 49 | 617 | 51 | 43 | 89 | 850 | 876 |
| derive.Vat | 48 | 627 | 50 | 35 | 92 | 851 | 876 |
| derive.Country | 48 | 615 | 49 | 34 | 91 | 837 | 866 |
| derive.OrderDay | 48 | 630 | 51 | 33 | 92 | 854 | 885 |
| derive.Size | 50 | 640 | 50 | 35 | 94 | 870 | 901 |
| split.rejected | 47 | 613 | 50 | 44 | 94 | 847 | 876 |
| split.good | 49 | 629 | 51 | 33 | 94 | 856 | 882 |
| changed.high | 48 | 574 | 50 | 35 | 86 | 793 | 802 |
| rejects.path | 47 | 563 | 49 | 32 | 82 | 772 | 779 |
| save.high | 48 | 563 | 48 | 33 | 90 | 782 | 784 |

PC, run 5:

| Changed | Compiler starts | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 47 | 617 | 50 | 44 | 92 | 849 | 882 |
| derive.Vat | 53 | 612 | 49 | 34 | 92 | 841 | 874 |
| derive.Country | 50 | 623 | 49 | 36 | 91 | 850 | 886 |
| derive.OrderDay | 51 | 621 | 49 | 43 | 91 | 854 | 890 |
| derive.Size | 50 | 630 | 50 | 35 | 90 | 855 | 889 |
| split.rejected | 49 | 610 | 50 | 33 | 90 | 831 | 868 |
| split.good | 48 | 610 | 50 | 35 | 93 | 836 | 869 |
| changed.high | 51 | 575 | 53 | 36 | 91 | 807 | 832 |
| rejects.path | 49 | 588 | 58 | 40 | 94 | 828 | 851 |
| save.high | 49 | 566 | 50 | 38 | 115 | 817 | 819 |
| derive.LineTotal | 48 | 633 | 48 | 42 | 96 | 867 | 908 |
| derive.Vat | 48 | 629 | 47 | 33 | 87 | 845 | 870 |
| derive.Country | 47 | 656 | 52 | 34 | 94 | 882 | 913 |
| derive.OrderDay | 49 | 622 | 50 | 34 | 91 | 845 | 875 |
| derive.Size | 48 | 635 | 51 | 34 | 89 | 857 | 886 |
| split.rejected | 49 | 611 | 57 | 42 | 91 | 851 | 880 |
| split.good | 48 | 611 | 51 | 43 | 92 | 845 | 871 |
| changed.high | 50 | 564 | 50 | 44 | 85 | 792 | 801 |
| rejects.path | 50 | 587 | 52 | 34 | 82 | 804 | 811 |
| save.high | 47 | 580 | 53 | 34 | 87 | 802 | 804 |

GitHub, Windows, run 1:

| Changed | Compiler starts | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 57 | 990 | 57 | 45 | 172 | 1322 | 1397 |
| derive.Vat | 58 | 996 | 58 | 48 | 177 | 1337 | 1405 |
| derive.Country | 58 | 1000 | 57 | 47 | 185 | 1348 | 1421 |
| derive.OrderDay | 57 | 996 | 57 | 47 | 168 | 1323 | 1395 |
| derive.Size | 56 | 994 | 59 | 47 | 171 | 1326 | 1398 |
| split.rejected | 57 | 1007 | 59 | 47 | 190 | 1359 | 1433 |
| split.good | 56 | 1001 | 61 | 46 | 175 | 1339 | 1403 |
| changed.high | 57 | 893 | 63 | 48 | 171 | 1231 | 1279 |
| rejects.path | 57 | 878 | 56 | 46 | 178 | 1215 | 1264 |
| save.high | 62 | 879 | 57 | 47 | 228 | 1273 | 1278 |
| derive.LineTotal | 59 | 982 | 58 | 44 | 170 | 1312 | 1369 |
| derive.Vat | 56 | 993 | 58 | 46 | 176 | 1328 | 1377 |
| derive.Country | 56 | 991 | 57 | 52 | 181 | 1337 | 1394 |
| derive.OrderDay | 58 | 997 | 58 | 47 | 173 | 1332 | 1391 |
| derive.Size | 57 | 1048 | 62 | 49 | 190 | 1406 | 1472 |
| split.rejected | 61 | 1015 | 59 | 46 | 178 | 1359 | 1418 |
| split.good | 60 | 998 | 59 | 54 | 172 | 1343 | 1396 |
| changed.high | 56 | 890 | 56 | 46 | 165 | 1213 | 1230 |
| rejects.path | 56 | 906 | 59 | 49 | 166 | 1236 | 1252 |
| save.high | 56 | 896 | 57 | 48 | 177 | 1233 | 1240 |

GitHub, Windows, run 2:

| Changed | Compiler starts | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 59 | 880 | 50 | 39 | 195 | 1222 | 1286 |
| derive.Vat | 51 | 886 | 52 | 40 | 153 | 1182 | 1264 |
| derive.Country | 51 | 891 | 54 | 39 | 159 | 1194 | 1265 |
| derive.OrderDay | 53 | 870 | 57 | 40 | 142 | 1162 | 1223 |
| derive.Size | 51 | 864 | 53 | 67 | 1650 | 2683 | 2828 |
| split.rejected | 50 | 863 | 56 | 136 | 1215 | 2320 | 2386 |
| split.good | 52 | 916 | 530 | 459 | 164 | 2122 | 2189 |
| changed.high | 58 | 934 | 76 | 251 | 1531 | 2849 | 3001 |
| rejects.path | 50 | 802 | 49 | 38 | 140 | 1079 | 1121 |
| save.high | 49 | 777 | 51 | 39 | 191 | 1107 | 1112 |
| derive.LineTotal | 49 | 827 | 51 | 40 | 149 | 1116 | 1156 |
| derive.Vat | 50 | 848 | 50 | 38 | 145 | 1131 | 1179 |
| derive.Country | 50 | 860 | 50 | 40 | 152 | 1151 | 1209 |
| derive.OrderDay | 58 | 878 | 52 | 42 | 183 | 1213 | 1265 |
| derive.Size | 49 | 892 | 53 | 39 | 162 | 1194 | 1247 |
| split.rejected | 53 | 831 | 50 | 40 | 149 | 1123 | 1174 |
| split.good | 49 | 827 | 51 | 40 | 152 | 1120 | 1168 |
| changed.high | 51 | 759 | 53 | 39 | 174 | 1076 | 1093 |
| rejects.path | 49 | 758 | 52 | 40 | 149 | 1047 | 1060 |
| save.high | 50 | 753 | 51 | 45 | 138 | 1037 | 1042 |

GitHub, Windows, run 3:

| Changed | Compiler starts | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 45 | 697 | 44 | 34 | 125 | 945 | 992 |
| derive.Vat | 45 | 743 | 47 | 35 | 138 | 1008 | 1054 |
| derive.Country | 46 | 702 | 47 | 35 | 155 | 984 | 1041 |
| derive.OrderDay | 47 | 738 | 46 | 33 | 127 | 991 | 1042 |
| derive.Size | 44 | 711 | 46 | 35 | 128 | 965 | 1016 |
| split.rejected | 45 | 693 | 45 | 34 | 127 | 944 | 996 |
| split.good | 44 | 683 | 48 | 36 | 153 | 963 | 1013 |
| changed.high | 45 | 638 | 47 | 34 | 128 | 892 | 928 |
| rejects.path | 44 | 626 | 44 | 33 | 123 | 871 | 906 |
| save.high | 43 | 624 | 44 | 35 | 179 | 925 | 929 |
| derive.LineTotal | 45 | 695 | 44 | 34 | 132 | 951 | 987 |
| derive.Vat | 44 | 692 | 45 | 34 | 132 | 947 | 982 |
| derive.Country | 43 | 696 | 44 | 34 | 148 | 964 | 1007 |
| derive.OrderDay | 45 | 700 | 45 | 34 | 128 | 951 | 993 |
| derive.Size | 44 | 714 | 45 | 33 | 126 | 962 | 1003 |
| split.rejected | 43 | 702 | 47 | 34 | 125 | 952 | 994 |
| split.good | 44 | 691 | 45 | 36 | 139 | 953 | 990 |
| changed.high | 44 | 633 | 45 | 34 | 114 | 870 | 884 |
| rejects.path | 43 | 630 | 45 | 33 | 115 | 866 | 877 |
| save.high | 44 | 699 | 52 | 43 | 134 | 972 | 977 |

GitHub, Linux, run 1:

| Changed | Compiler starts | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 14 | 672 | 14 | 31 | 81 | 813 | 850 |
| derive.Vat | 14 | 663 | 14 | 31 | 80 | 802 | 839 |
| derive.Country | 13 | 663 | 18 | 33 | 82 | 809 | 850 |
| derive.OrderDay | 14 | 684 | 14 | 31 | 80 | 823 | 864 |
| derive.Size | 13 | 679 | 17 | 39 | 81 | 830 | 870 |
| split.rejected | 13 | 658 | 19 | 33 | 81 | 804 | 844 |
| split.good | 16 | 671 | 15 | 32 | 80 | 813 | 851 |
| changed.high | 14 | 593 | 18 | 36 | 78 | 739 | 766 |
| rejects.path | 16 | 589 | 14 | 31 | 78 | 729 | 755 |
| save.high | 14 | 593 | 19 | 33 | 104 | 763 | 765 |
| derive.LineTotal | 14 | 659 | 14 | 31 | 80 | 797 | 824 |
| derive.Vat | 13 | 662 | 15 | 32 | 80 | 802 | 830 |
| derive.Country | 16 | 682 | 16 | 31 | 81 | 825 | 857 |
| derive.OrderDay | 17 | 667 | 16 | 32 | 80 | 812 | 845 |
| derive.Size | 13 | 678 | 14 | 31 | 80 | 816 | 848 |
| split.rejected | 17 | 673 | 14 | 32 | 81 | 817 | 850 |
| split.good | 13 | 655 | 15 | 31 | 79 | 793 | 821 |
| changed.high | 16 | 586 | 16 | 32 | 70 | 720 | 724 |
| rejects.path | 16 | 610 | 18 | 33 | 69 | 746 | 749 |
| save.high | 13 | 612 | 14 | 31 | 72 | 742 | 744 |

GitHub, Linux, run 2:

| Changed | Compiler starts | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 27 | 1080 | 25 | 51 | 119 | 1303 | 1359 |
| derive.Vat | 21 | 1061 | 24 | 50 | 118 | 1275 | 1330 |
| derive.Country | 23 | 1075 | 28 | 50 | 117 | 1293 | 1353 |
| derive.OrderDay | 27 | 1082 | 33 | 51 | 125 | 1319 | 1380 |
| derive.Size | 26 | 1092 | 25 | 51 | 121 | 1313 | 1374 |
| split.rejected | 23 | 1072 | 30 | 49 | 122 | 1295 | 1357 |
| split.good | 27 | 1035 | 28 | 49 | 120 | 1258 | 1315 |
| changed.high | 23 | 946 | 29 | 49 | 113 | 1159 | 1200 |
| rejects.path | 26 | 917 | 28 | 49 | 117 | 1138 | 1179 |
| save.high | 22 | 947 | 22 | 49 | 155 | 1195 | 1198 |
| derive.LineTotal | 26 | 1050 | 32 | 52 | 120 | 1279 | 1321 |
| derive.Vat | 23 | 1067 | 24 | 48 | 114 | 1276 | 1317 |
| derive.Country | 26 | 1065 | 31 | 49 | 118 | 1289 | 1340 |
| derive.OrderDay | 26 | 1068 | 24 | 48 | 119 | 1285 | 1336 |
| derive.Size | 22 | 1083 | 29 | 49 | 121 | 1305 | 1356 |
| split.rejected | 22 | 1057 | 24 | 48 | 121 | 1272 | 1323 |
| split.good | 23 | 1038 | 31 | 49 | 119 | 1260 | 1303 |
| changed.high | 25 | 943 | 29 | 49 | 105 | 1151 | 1156 |
| rejects.path | 21 | 934 | 28 | 49 | 102 | 1134 | 1139 |
| save.high | 22 | 929 | 23 | 49 | 107 | 1129 | 1132 |

GitHub, Linux, run 3:

| Changed | Compiler starts | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 18 | 829 | 24 | 38 | 99 | 1008 | 1053 |
| derive.Vat | 22 | 823 | 19 | 38 | 348 | 1249 | 1297 |
| derive.Country | 17 | 823 | 19 | 38 | 95 | 992 | 1043 |
| derive.OrderDay | 17 | 819 | 20 | 39 | 97 | 991 | 1039 |
| derive.Size | 21 | 813 | 24 | 42 | 141 | 1040 | 1100 |
| split.rejected | 18 | 807 | 20 | 38 | 108 | 991 | 1040 |
| split.good | 18 | 811 | 19 | 38 | 107 | 994 | 1040 |
| changed.high | 18 | 747 | 20 | 40 | 112 | 935 | 969 |
| rejects.path | 22 | 735 | 19 | 38 | 96 | 910 | 955 |
| save.high | 17 | 723 | 19 | 38 | 154 | 951 | 953 |
| derive.LineTotal | 17 | 816 | 24 | 38 | 107 | 1001 | 1035 |
| derive.Vat | 21 | 815 | 19 | 39 | 94 | 988 | 1022 |
| derive.Country | 21 | 826 | 21 | 38 | 107 | 1012 | 1053 |
| derive.OrderDay | 20 | 849 | 23 | 39 | 96 | 1028 | 1073 |
| derive.Size | 21 | 840 | 19 | 38 | 102 | 1020 | 1071 |
| split.rejected | 17 | 818 | 23 | 39 | 116 | 1013 | 1062 |
| split.good | 18 | 819 | 24 | 38 | 94 | 993 | 1043 |
| changed.high | 17 | 727 | 23 | 39 | 81 | 887 | 892 |
| rejects.path | 17 | 728 | 19 | 38 | 101 | 904 | 908 |
| save.high | 17 | 733 | 25 | 38 | 234 | 1046 | 1048 |

## For comparison: a compile process that stays open

PC, run 1:

| Changed | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 102 | 48 | 33 | 92 | 275 | 308 |
| derive.Vat | 71 | 49 | 33 | 89 | 242 | 274 |
| derive.Country | 88 | 48 | 33 | 90 | 259 | 295 |
| derive.OrderDay | 99 | 49 | 33 | 92 | 272 | 308 |
| derive.Size | 86 | 53 | 35 | 89 | 263 | 298 |
| split.rejected | 104 | 53 | 32 | 91 | 279 | 315 |
| split.good | 90 | 49 | 33 | 90 | 262 | 294 |
| changed.high | 97 | 48 | 33 | 89 | 267 | 292 |
| rejects.path | 60 | 49 | 32 | 94 | 235 | 260 |
| save.high | 75 | 49 | 32 | 113 | 268 | 270 |
| derive.LineTotal | 105 | 50 | 34 | 91 | 280 | 306 |
| derive.Vat | 92 | 48 | 34 | 88 | 262 | 287 |
| derive.Country | 120 | 48 | 36 | 91 | 295 | 324 |
| derive.OrderDay | 115 | 48 | 34 | 91 | 288 | 319 |
| derive.Size | 110 | 51 | 35 | 92 | 287 | 318 |
| split.rejected | 122 | 48 | 34 | 90 | 294 | 322 |
| split.good | 101 | 49 | 33 | 91 | 274 | 300 |
| changed.high | 81 | 52 | 33 | 83 | 249 | 256 |
| rejects.path | 109 | 51 | 34 | 83 | 276 | 284 |
| save.high | 94 | 49 | 34 | 87 | 264 | 267 |

PC, run 2:

| Changed | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 100 | 48 | 35 | 93 | 276 | 307 |
| derive.Vat | 73 | 49 | 35 | 91 | 248 | 281 |
| derive.Country | 83 | 49 | 34 | 90 | 255 | 289 |
| derive.OrderDay | 92 | 48 | 32 | 118 | 289 | 323 |
| derive.Size | 89 | 48 | 33 | 88 | 259 | 293 |
| split.rejected | 127 | 50 | 34 | 91 | 301 | 337 |
| split.good | 91 | 50 | 34 | 88 | 263 | 297 |
| changed.high | 79 | 46 | 32 | 90 | 247 | 273 |
| rejects.path | 61 | 52 | 33 | 90 | 237 | 261 |
| save.high | 78 | 48 | 34 | 114 | 273 | 275 |
| derive.LineTotal | 107 | 48 | 34 | 88 | 277 | 303 |
| derive.Vat | 91 | 49 | 33 | 88 | 261 | 286 |
| derive.Country | 123 | 47 | 32 | 91 | 292 | 320 |
| derive.OrderDay | 118 | 51 | 36 | 91 | 296 | 325 |
| derive.Size | 111 | 47 | 34 | 91 | 283 | 313 |
| split.rejected | 110 | 47 | 34 | 91 | 282 | 313 |
| split.good | 112 | 52 | 32 | 88 | 283 | 307 |
| changed.high | 81 | 50 | 33 | 81 | 245 | 252 |
| rejects.path | 98 | 49 | 34 | 84 | 266 | 273 |
| save.high | 102 | 45 | 32 | 84 | 263 | 266 |

PC, run 3:

| Changed | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 106 | 54 | 33 | 88 | 282 | 314 |
| derive.Vat | 76 | 51 | 33 | 88 | 248 | 281 |
| derive.Country | 92 | 50 | 35 | 95 | 272 | 308 |
| derive.OrderDay | 109 | 49 | 34 | 87 | 279 | 313 |
| derive.Size | 85 | 49 | 32 | 86 | 253 | 287 |
| split.rejected | 122 | 50 | 33 | 88 | 294 | 329 |
| split.good | 89 | 49 | 34 | 89 | 261 | 295 |
| changed.high | 80 | 51 | 32 | 92 | 255 | 279 |
| rejects.path | 65 | 52 | 34 | 90 | 241 | 266 |
| save.high | 80 | 48 | 34 | 112 | 275 | 277 |
| derive.LineTotal | 110 | 49 | 35 | 87 | 282 | 305 |
| derive.Vat | 96 | 49 | 31 | 89 | 265 | 291 |
| derive.Country | 124 | 49 | 35 | 91 | 299 | 328 |
| derive.OrderDay | 131 | 49 | 32 | 92 | 304 | 334 |
| derive.Size | 108 | 52 | 37 | 91 | 287 | 316 |
| split.rejected | 113 | 48 | 32 | 91 | 283 | 312 |
| split.good | 124 | 53 | 37 | 102 | 316 | 341 |
| changed.high | 82 | 51 | 34 | 82 | 249 | 257 |
| rejects.path | 105 | 48 | 32 | 81 | 267 | 274 |
| save.high | 100 | 48 | 34 | 86 | 267 | 269 |

PC, run 4:

| Changed | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 105 | 50 | 33 | 90 | 278 | 313 |
| derive.Vat | 73 | 49 | 34 | 92 | 248 | 282 |
| derive.Country | 90 | 50 | 36 | 91 | 266 | 302 |
| derive.OrderDay | 101 | 51 | 34 | 90 | 276 | 313 |
| derive.Size | 92 | 53 | 33 | 94 | 272 | 307 |
| split.rejected | 134 | 50 | 35 | 91 | 309 | 345 |
| split.good | 94 | 52 | 34 | 93 | 274 | 307 |
| changed.high | 83 | 51 | 33 | 92 | 259 | 284 |
| rejects.path | 62 | 48 | 33 | 90 | 233 | 259 |
| save.high | 83 | 48 | 33 | 114 | 277 | 279 |
| derive.LineTotal | 109 | 50 | 34 | 91 | 284 | 308 |
| derive.Vat | 92 | 47 | 33 | 88 | 260 | 285 |
| derive.Country | 125 | 49 | 33 | 93 | 300 | 329 |
| derive.OrderDay | 132 | 50 | 32 | 93 | 308 | 337 |
| derive.Size | 109 | 49 | 34 | 93 | 286 | 314 |
| split.rejected | 114 | 51 | 35 | 92 | 291 | 319 |
| split.good | 119 | 50 | 33 | 90 | 292 | 317 |
| changed.high | 80 | 48 | 34 | 84 | 246 | 254 |
| rejects.path | 103 | 49 | 35 | 83 | 271 | 278 |
| save.high | 104 | 54 | 34 | 87 | 279 | 281 |

PC, run 5:

| Changed | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 111 | 52 | 35 | 113 | 311 | 345 |
| derive.Vat | 434 | 53 | 34 | 92 | 613 | 646 |
| derive.Country | 120 | 51 | 33 | 96 | 300 | 336 |
| derive.OrderDay | 123 | 50 | 35 | 97 | 305 | 340 |
| derive.Size | 105 | 52 | 35 | 110 | 303 | 342 |
| split.rejected | 117 | 51 | 34 | 102 | 303 | 342 |
| split.good | 115 | 50 | 35 | 100 | 300 | 333 |
| changed.high | 99 | 50 | 33 | 90 | 272 | 297 |
| rejects.path | 65 | 51 | 33 | 89 | 238 | 263 |
| save.high | 82 | 51 | 35 | 112 | 280 | 283 |
| derive.LineTotal | 118 | 51 | 35 | 91 | 295 | 320 |
| derive.Vat | 93 | 52 | 36 | 92 | 273 | 299 |
| derive.Country | 142 | 50 | 35 | 94 | 320 | 352 |
| derive.OrderDay | 119 | 53 | 36 | 97 | 304 | 335 |
| derive.Size | 126 | 53 | 35 | 94 | 308 | 338 |
| split.rejected | 122 | 52 | 35 | 93 | 303 | 331 |
| split.good | 108 | 49 | 33 | 90 | 281 | 306 |
| changed.high | 81 | 50 | 34 | 83 | 248 | 256 |
| rejects.path | 98 | 47 | 33 | 80 | 258 | 265 |
| save.high | 100 | 51 | 34 | 85 | 269 | 272 |

GitHub, Windows, run 1:

| Changed | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 141 | 58 | 47 | 183 | 428 | 497 |
| derive.Vat | 103 | 59 | 46 | 186 | 394 | 464 |
| derive.Country | 105 | 57 | 51 | 196 | 408 | 481 |
| derive.OrderDay | 131 | 57 | 51 | 193 | 432 | 514 |
| derive.Size | 163 | 61 | 47 | 181 | 452 | 529 |
| split.rejected | 136 | 57 | 46 | 185 | 424 | 497 |
| split.good | 138 | 59 | 46 | 174 | 418 | 497 |
| changed.high | 96 | 57 | 45 | 163 | 362 | 414 |
| rejects.path | 95 | 57 | 46 | 209 | 408 | 460 |
| save.high | 109 | 57 | 49 | 230 | 444 | 450 |
| derive.LineTotal | 139 | 60 | 46 | 184 | 428 | 477 |
| derive.Vat | 122 | 59 | 52 | 204 | 437 | 488 |
| derive.Country | 151 | 57 | 47 | 174 | 430 | 490 |
| derive.OrderDay | 159 | 57 | 58 | 175 | 449 | 513 |
| derive.Size | 169 | 61 | 47 | 190 | 467 | 526 |
| split.rejected | 121 | 60 | 57 | 190 | 427 | 488 |
| split.good | 113 | 59 | 47 | 194 | 413 | 468 |
| changed.high | 124 | 59 | 46 | 172 | 401 | 419 |
| rejects.path | 128 | 58 | 47 | 166 | 398 | 416 |
| save.high | 94 | 57 | 47 | 190 | 388 | 394 |

GitHub, Windows, run 2:

| Changed | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 115 | 50 | 38 | 142 | 345 | 403 |
| derive.Vat | 111 | 52 | 41 | 156 | 360 | 422 |
| derive.Country | 80 | 51 | 40 | 146 | 318 | 377 |
| derive.OrderDay | 101 | 52 | 40 | 157 | 349 | 414 |
| derive.Size | 128 | 61 | 37 | 149 | 375 | 436 |
| split.rejected | 119 | 51 | 41 | 182 | 392 | 452 |
| split.good | 98 | 54 | 41 | 151 | 344 | 400 |
| changed.high | 83 | 53 | 39 | 147 | 322 | 366 |
| rejects.path | 75 | 52 | 40 | 146 | 313 | 357 |
| save.high | 113 | 52 | 40 | 178 | 383 | 387 |
| derive.LineTotal | 116 | 57 | 40 | 185 | 397 | 442 |
| derive.Vat | 104 | 52 | 40 | 145 | 340 | 387 |
| derive.Country | 132 | 51 | 41 | 156 | 380 | 431 |
| derive.OrderDay | 129 | 51 | 41 | 168 | 390 | 444 |
| derive.Size | 138 | 51 | 41 | 147 | 376 | 434 |
| split.rejected | 107 | 53 | 42 | 149 | 350 | 404 |
| split.good | 100 | 55 | 41 | 149 | 345 | 388 |
| changed.high | 111 | 54 | 40 | 141 | 347 | 363 |
| rejects.path | 102 | 52 | 43 | 135 | 332 | 346 |
| save.high | 89 | 53 | 46 | 149 | 337 | 342 |

GitHub, Windows, run 3:

| Changed | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 90 | 49 | 34 | 131 | 304 | 361 |
| derive.Vat | 72 | 46 | 36 | 150 | 304 | 357 |
| derive.Country | 82 | 45 | 36 | 128 | 290 | 341 |
| derive.OrderDay | 123 | 46 | 34 | 137 | 340 | 391 |
| derive.Size | 103 | 48 | 33 | 131 | 315 | 366 |
| split.rejected | 92 | 46 | 34 | 134 | 306 | 356 |
| split.good | 99 | 47 | 35 | 135 | 316 | 368 |
| changed.high | 63 | 45 | 36 | 140 | 284 | 321 |
| rejects.path | 72 | 48 | 35 | 173 | 328 | 364 |
| save.high | 66 | 45 | 35 | 160 | 306 | 313 |
| derive.LineTotal | 168 | 47 | 35 | 145 | 395 | 435 |
| derive.Vat | 98 | 46 | 35 | 136 | 315 | 353 |
| derive.Country | 107 | 46 | 36 | 126 | 314 | 366 |
| derive.OrderDay | 100 | 46 | 35 | 133 | 313 | 362 |
| derive.Size | 115 | 45 | 41 | 129 | 330 | 377 |
| split.rejected | 97 | 46 | 36 | 141 | 320 | 366 |
| split.good | 91 | 47 | 35 | 133 | 306 | 348 |
| changed.high | 131 | 50 | 35 | 127 | 342 | 356 |
| rejects.path | 81 | 47 | 35 | 121 | 283 | 300 |
| save.high | 76 | 46 | 34 | 131 | 286 | 291 |

GitHub, Linux, run 1:

| Changed | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 85 | 18 | 32 | 81 | 217 | 271 |
| derive.Vat | 65 | 14 | 31 | 80 | 190 | 228 |
| derive.Country | 64 | 17 | 32 | 81 | 194 | 234 |
| derive.OrderDay | 86 | 14 | 31 | 80 | 212 | 252 |
| derive.Size | 56 | 14 | 31 | 80 | 182 | 222 |
| split.rejected | 56 | 15 | 31 | 79 | 181 | 220 |
| split.good | 68 | 14 | 31 | 81 | 194 | 232 |
| changed.high | 54 | 15 | 32 | 80 | 180 | 207 |
| rejects.path | 44 | 14 | 32 | 79 | 170 | 197 |
| save.high | 54 | 16 | 32 | 107 | 208 | 209 |
| derive.LineTotal | 157 | 15 | 32 | 79 | 282 | 309 |
| derive.Vat | 95 | 16 | 32 | 81 | 223 | 254 |
| derive.Country | 109 | 14 | 31 | 80 | 234 | 267 |
| derive.OrderDay | 108 | 19 | 39 | 87 | 254 | 286 |
| derive.Size | 123 | 14 | 31 | 80 | 248 | 281 |
| split.rejected | 101 | 14 | 31 | 87 | 232 | 266 |
| split.good | 95 | 16 | 31 | 79 | 222 | 250 |
| changed.high | 126 | 18 | 37 | 69 | 250 | 254 |
| rejects.path | 99 | 15 | 31 | 69 | 214 | 218 |
| save.high | 80 | 18 | 33 | 70 | 201 | 203 |

GitHub, Linux, run 2:

| Changed | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 136 | 24 | 49 | 130 | 339 | 395 |
| derive.Vat | 93 | 29 | 49 | 116 | 287 | 341 |
| derive.Country | 84 | 24 | 49 | 119 | 276 | 335 |
| derive.OrderDay | 119 | 23 | 48 | 117 | 307 | 368 |
| derive.Size | 130 | 24 | 48 | 134 | 335 | 396 |
| split.rejected | 130 | 24 | 49 | 124 | 327 | 387 |
| split.good | 124 | 23 | 50 | 122 | 320 | 390 |
| changed.high | 93 | 25 | 49 | 120 | 286 | 328 |
| rejects.path | 75 | 25 | 49 | 119 | 268 | 308 |
| save.high | 108 | 31 | 51 | 153 | 343 | 345 |
| derive.LineTotal | 149 | 24 | 48 | 115 | 336 | 377 |
| derive.Vat | 134 | 23 | 49 | 118 | 323 | 364 |
| derive.Country | 171 | 22 | 49 | 118 | 360 | 410 |
| derive.OrderDay | 163 | 22 | 49 | 122 | 357 | 408 |
| derive.Size | 175 | 24 | 50 | 122 | 371 | 423 |
| split.rejected | 133 | 23 | 49 | 123 | 329 | 381 |
| split.good | 145 | 29 | 50 | 124 | 348 | 391 |
| changed.high | 143 | 30 | 51 | 109 | 332 | 339 |
| rejects.path | 143 | 24 | 49 | 108 | 324 | 330 |
| save.high | 111 | 28 | 49 | 109 | 297 | 299 |

GitHub, Linux, run 3:

| Changed | Compiles | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 100 | 19 | 39 | 147 | 305 | 375 |
| derive.Vat | 72 | 21 | 38 | 228 | 359 | 460 |
| derive.Country | 86 | 23 | 39 | 220 | 367 | 459 |
| derive.OrderDay | 117 | 19 | 39 | 117 | 292 | 348 |
| derive.Size | 125 | 23 | 38 | 332 | 517 | 569 |
| split.rejected | 119 | 19 | 39 | 109 | 285 | 341 |
| split.good | 105 | 21 | 38 | 96 | 261 | 307 |
| changed.high | 86 | 22 | 40 | 124 | 272 | 360 |
| rejects.path | 55 | 25 | 39 | 96 | 214 | 248 |
| save.high | 71 | 22 | 39 | 129 | 262 | 264 |
| derive.LineTotal | 117 | 19 | 39 | 96 | 269 | 308 |
| derive.Vat | 101 | 23 | 39 | 116 | 278 | 312 |
| derive.Country | 139 | 19 | 38 | 96 | 293 | 334 |
| derive.OrderDay | 131 | 18 | 39 | 98 | 286 | 327 |
| derive.Size | 146 | 20 | 41 | 151 | 357 | 400 |
| split.rejected | 113 | 19 | 39 | 103 | 273 | 315 |
| split.good | 125 | 24 | 39 | 95 | 283 | 317 |
| changed.high | 105 | 20 | 40 | 95 | 260 | 265 |
| rejects.path | 122 | 20 | 39 | 86 | 266 | 271 |
| save.high | 85 | 22 | 39 | 94 | 239 | 241 |

## For comparison: a new process each time, compiler not as machine code

PC, run 1:

| Changed | Compile and its start | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 1172 | 50 | 32 | 90 | 1345 | 1376 |
| derive.Vat | 1189 | 52 | 33 | 92 | 1366 | 1399 |
| derive.Country | 1178 | 52 | 42 | 90 | 1362 | 1397 |
| derive.OrderDay | 1195 | 49 | 44 | 91 | 1378 | 1414 |
| derive.Size | 1187 | 49 | 34 | 90 | 1360 | 1397 |
| split.rejected | 1186 | 50 | 34 | 92 | 1362 | 1397 |
| split.good | 1179 | 58 | 32 | 91 | 1359 | 1393 |
| changed.high | 1010 | 61 | 33 | 89 | 1194 | 1218 |
| rejects.path | 1033 | 49 | 34 | 90 | 1205 | 1230 |
| save.high | 1013 | 49 | 32 | 113 | 1207 | 1209 |
| derive.LineTotal | 1186 | 48 | 33 | 90 | 1357 | 1383 |
| derive.Vat | 1176 | 51 | 33 | 91 | 1351 | 1376 |
| derive.Country | 1197 | 48 | 33 | 93 | 1371 | 1401 |
| derive.OrderDay | 1205 | 49 | 32 | 92 | 1378 | 1407 |
| derive.Size | 1220 | 49 | 42 | 91 | 1401 | 1431 |
| split.rejected | 1196 | 50 | 33 | 91 | 1369 | 1399 |
| split.good | 1173 | 50 | 36 | 89 | 1348 | 1374 |
| changed.high | 1011 | 50 | 33 | 83 | 1177 | 1185 |
| rejects.path | 1014 | 49 | 34 | 84 | 1181 | 1189 |
| save.high | 1028 | 49 | 33 | 89 | 1198 | 1201 |

PC, run 2:

| Changed | Compile and its start | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 1151 | 52 | 32 | 90 | 1325 | 1358 |
| derive.Vat | 1162 | 50 | 35 | 91 | 1337 | 1371 |
| derive.Country | 1170 | 50 | 42 | 196 | 1458 | 1494 |
| derive.OrderDay | 1174 | 53 | 42 | 91 | 1359 | 1395 |
| derive.Size | 1184 | 49 | 42 | 89 | 1364 | 1399 |
| split.rejected | 1162 | 50 | 34 | 96 | 1343 | 1380 |
| split.good | 1187 | 48 | 34 | 90 | 1358 | 1392 |
| changed.high | 1010 | 52 | 45 | 89 | 1196 | 1221 |
| rejects.path | 1016 | 50 | 35 | 88 | 1188 | 1212 |
| save.high | 1010 | 48 | 32 | 109 | 1199 | 1202 |
| derive.LineTotal | 1170 | 47 | 35 | 88 | 1340 | 1364 |
| derive.Vat | 1166 | 49 | 34 | 90 | 1339 | 1364 |
| derive.Country | 1205 | 50 | 44 | 93 | 1393 | 1421 |
| derive.OrderDay | 1175 | 50 | 43 | 89 | 1357 | 1388 |
| derive.Size | 1250 | 48 | 42 | 92 | 1432 | 1461 |
| split.rejected | 1188 | 49 | 44 | 93 | 1375 | 1404 |
| split.good | 1187 | 50 | 43 | 88 | 1368 | 1393 |
| changed.high | 996 | 51 | 42 | 113 | 1203 | 1209 |
| rejects.path | 999 | 51 | 43 | 80 | 1174 | 1181 |
| save.high | 1000 | 49 | 42 | 87 | 1177 | 1180 |

PC, run 3:

| Changed | Compile and its start | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 1150 | 48 | 43 | 88 | 1330 | 1364 |
| derive.Vat | 1155 | 50 | 34 | 92 | 1331 | 1365 |
| derive.Country | 1171 | 58 | 36 | 92 | 1357 | 1393 |
| derive.OrderDay | 1182 | 51 | 35 | 100 | 1367 | 1406 |
| derive.Size | 1191 | 49 | 40 | 91 | 1372 | 1408 |
| split.rejected | 1180 | 51 | 33 | 91 | 1355 | 1390 |
| split.good | 1247 | 51 | 36 | 96 | 1430 | 1466 |
| changed.high | 1032 | 53 | 34 | 89 | 1208 | 1233 |
| rejects.path | 1017 | 49 | 43 | 90 | 1197 | 1222 |
| save.high | 1002 | 47 | 42 | 114 | 1205 | 1207 |
| derive.LineTotal | 1174 | 48 | 33 | 90 | 1345 | 1371 |
| derive.Vat | 1178 | 54 | 35 | 92 | 1359 | 1385 |
| derive.Country | 1207 | 49 | 34 | 90 | 1380 | 1410 |
| derive.OrderDay | 1193 | 48 | 42 | 91 | 1373 | 1402 |
| derive.Size | 1215 | 49 | 43 | 93 | 1401 | 1432 |
| split.rejected | 1167 | 47 | 33 | 90 | 1337 | 1365 |
| split.good | 1177 | 49 | 34 | 93 | 1354 | 1377 |
| changed.high | 1001 | 50 | 42 | 98 | 1190 | 1197 |
| rejects.path | 1018 | 51 | 34 | 556 | 1659 | 1665 |
| save.high | 1010 | 52 | 32 | 85 | 1179 | 1181 |

PC, run 4:

| Changed | Compile and its start | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 1185 | 49 | 34 | 90 | 1357 | 1391 |
| derive.Vat | 1182 | 49 | 34 | 93 | 1358 | 1392 |
| derive.Country | 1196 | 53 | 35 | 94 | 1377 | 1414 |
| derive.OrderDay | 1201 | 52 | 34 | 91 | 1377 | 1413 |
| derive.Size | 1196 | 49 | 32 | 94 | 1371 | 1405 |
| split.rejected | 1183 | 51 | 35 | 92 | 1360 | 1396 |
| split.good | 1183 | 51 | 34 | 89 | 1357 | 1390 |
| changed.high | 1016 | 50 | 35 | 89 | 1190 | 1214 |
| rejects.path | 1023 | 49 | 33 | 90 | 1195 | 1219 |
| save.high | 1019 | 52 | 34 | 112 | 1217 | 1220 |
| derive.LineTotal | 1187 | 48 | 35 | 93 | 1363 | 1386 |
| derive.Vat | 1171 | 52 | 33 | 90 | 1346 | 1370 |
| derive.Country | 1224 | 52 | 36 | 92 | 1404 | 1434 |
| derive.OrderDay | 1212 | 50 | 43 | 92 | 1397 | 1425 |
| derive.Size | 1225 | 50 | 33 | 93 | 1400 | 1432 |
| split.rejected | 1196 | 49 | 35 | 92 | 1372 | 1400 |
| split.good | 1171 | 48 | 32 | 91 | 1342 | 1368 |
| changed.high | 1020 | 49 | 33 | 82 | 1183 | 1191 |
| rejects.path | 996 | 50 | 36 | 83 | 1164 | 1172 |
| save.high | 1002 | 50 | 34 | 88 | 1173 | 1176 |

PC, run 5:

| Changed | Compile and its start | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 1179 | 50 | 34 | 93 | 1357 | 1390 |
| derive.Vat | 1176 | 51 | 44 | 91 | 1362 | 1395 |
| derive.Country | 1166 | 50 | 32 | 181 | 1429 | 1466 |
| derive.OrderDay | 1201 | 49 | 33 | 91 | 1375 | 1411 |
| derive.Size | 1181 | 48 | 33 | 91 | 1354 | 1389 |
| split.rejected | 1183 | 53 | 33 | 94 | 1363 | 1399 |
| split.good | 1191 | 50 | 33 | 91 | 1366 | 1399 |
| changed.high | 1009 | 47 | 33 | 90 | 1178 | 1204 |
| rejects.path | 1038 | 52 | 34 | 91 | 1214 | 1240 |
| save.high | 1009 | 51 | 34 | 112 | 1206 | 1209 |
| derive.LineTotal | 1231 | 56 | 39 | 94 | 1420 | 1446 |
| derive.Vat | 1246 | 50 | 33 | 89 | 1419 | 1444 |
| derive.Country | 1202 | 50 | 33 | 91 | 1376 | 1406 |
| derive.OrderDay | 1214 | 50 | 33 | 90 | 1388 | 1417 |
| derive.Size | 1217 | 49 | 34 | 92 | 1391 | 1420 |
| split.rejected | 1226 | 53 | 39 | 98 | 1416 | 1446 |
| split.good | 1230 | 48 | 32 | 92 | 1402 | 1427 |
| changed.high | 1037 | 51 | 34 | 81 | 1202 | 1210 |
| rejects.path | 984 | 50 | 32 | 81 | 1147 | 1156 |
| save.high | 1014 | 52 | 33 | 100 | 1200 | 1203 |

GitHub, Windows, run 1:

| Changed | Compile and its start | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 2165 | 59 | 59 | 191 | 2474 | 2538 |
| derive.Vat | 2133 | 61 | 47 | 182 | 2422 | 2488 |
| derive.Country | 2096 | 56 | 46 | 166 | 2364 | 2434 |
| derive.OrderDay | 2049 | 58 | 51 | 180 | 2338 | 2411 |
| derive.Size | 2113 | 61 | 46 | 197 | 2416 | 2486 |
| split.rejected | 2024 | 60 | 55 | 178 | 2317 | 2393 |
| split.good | 2012 | 61 | 47 | 174 | 2294 | 2358 |
| changed.high | 1752 | 60 | 52 | 178 | 2041 | 2090 |
| rejects.path | 1755 | 58 | 45 | 174 | 2033 | 2080 |
| save.high | 1751 | 60 | 46 | 227 | 2084 | 2092 |
| derive.LineTotal | 2047 | 59 | 46 | 170 | 2322 | 2371 |
| derive.Vat | 2032 | 57 | 46 | 168 | 2304 | 2353 |
| derive.Country | 2047 | 58 | 48 | 189 | 2341 | 2400 |
| derive.OrderDay | 2074 | 57 | 46 | 172 | 2348 | 2410 |
| derive.Size | 2124 | 57 | 50 | 177 | 2407 | 2475 |
| split.rejected | 2069 | 57 | 46 | 172 | 2344 | 2404 |
| split.good | 2047 | 58 | 47 | 187 | 2339 | 2388 |
| changed.high | 1737 | 59 | 50 | 160 | 2006 | 2023 |
| rejects.path | 1762 | 57 | 47 | 166 | 2032 | 2048 |
| save.high | 1759 | 61 | 47 | 178 | 2044 | 2050 |

GitHub, Windows, run 2:

| Changed | Compile and its start | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 1758 | 51 | 38 | 146 | 1993 | 2047 |
| derive.Vat | 1824 | 52 | 39 | 143 | 2058 | 2113 |
| derive.Country | 1668 | 50 | 41 | 142 | 1901 | 1960 |
| derive.OrderDay | 1669 | 51 | 40 | 144 | 1904 | 1968 |
| derive.Size | 1664 | 53 | 39 | 141 | 1897 | 1962 |
| split.rejected | 1638 | 49 | 39 | 149 | 1875 | 1933 |
| split.good | 1672 | 51 | 40 | 141 | 1904 | 1992 |
| changed.high | 1412 | 50 | 38 | 152 | 1652 | 1693 |
| rejects.path | 1418 | 50 | 38 | 150 | 1657 | 1700 |
| save.high | 1436 | 55 | 39 | 176 | 1706 | 1710 |
| derive.LineTotal | 1638 | 49 | 40 | 138 | 1864 | 1917 |
| derive.Vat | 1649 | 51 | 40 | 141 | 1881 | 1920 |
| derive.Country | 1678 | 49 | 38 | 161 | 1926 | 1975 |
| derive.OrderDay | 1708 | 49 | 39 | 143 | 1940 | 1989 |
| derive.Size | 1715 | 51 | 39 | 150 | 1955 | 2007 |
| split.rejected | 1665 | 50 | 43 | 169 | 1926 | 1981 |
| split.good | 1710 | 51 | 42 | 149 | 1953 | 1997 |
| changed.high | 1489 | 52 | 38 | 127 | 1706 | 1719 |
| rejects.path | 1427 | 49 | 44 | 149 | 1669 | 1682 |
| save.high | 1412 | 49 | 38 | 141 | 1640 | 1645 |

GitHub, Windows, run 3:

| Changed | Compile and its start | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 1438 | 49 | 43 | 131 | 1661 | 1708 |
| derive.Vat | 1586 | 52 | 39 | 137 | 1814 | 1869 |
| derive.Country | 1523 | 48 | 34 | 138 | 1744 | 1798 |
| derive.OrderDay | 1396 | 46 | 34 | 129 | 1606 | 1657 |
| derive.Size | 1411 | 45 | 35 | 132 | 1622 | 1673 |
| split.rejected | 1373 | 46 | 35 | 128 | 1581 | 1632 |
| split.good | 1368 | 50 | 36 | 132 | 1586 | 1633 |
| changed.high | 1179 | 44 | 34 | 129 | 1386 | 1425 |
| rejects.path | 1174 | 45 | 34 | 131 | 1384 | 1425 |
| save.high | 1181 | 53 | 34 | 169 | 1437 | 1441 |
| derive.LineTotal | 1455 | 45 | 35 | 134 | 1669 | 1704 |
| derive.Vat | 1496 | 48 | 36 | 129 | 1709 | 1772 |
| derive.Country | 1466 | 45 | 37 | 130 | 1678 | 1721 |
| derive.OrderDay | 1432 | 47 | 35 | 150 | 1663 | 1705 |
| derive.Size | 1479 | 47 | 34 | 128 | 1688 | 1730 |
| split.rejected | 1387 | 47 | 35 | 148 | 1618 | 1662 |
| split.good | 1425 | 46 | 34 | 135 | 1639 | 1674 |
| changed.high | 1187 | 47 | 34 | 131 | 1399 | 1411 |
| rejects.path | 1187 | 44 | 34 | 121 | 1387 | 1399 |
| save.high | 1250 | 49 | 36 | 137 | 1472 | 1477 |

GitHub, Linux, run 1:

| Changed | Compile and its start | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 1319 | 19 | 37 | 79 | 1453 | 1491 |
| derive.Vat | 1334 | 21 | 36 | 80 | 1471 | 1509 |
| derive.Country | 1285 | 15 | 32 | 80 | 1412 | 1453 |
| derive.OrderDay | 1298 | 14 | 32 | 81 | 1425 | 1466 |
| derive.Size | 1303 | 14 | 31 | 79 | 1427 | 1467 |
| split.rejected | 1271 | 17 | 34 | 80 | 1402 | 1441 |
| split.good | 1285 | 14 | 31 | 79 | 1409 | 1447 |
| changed.high | 1095 | 20 | 35 | 79 | 1229 | 1256 |
| rejects.path | 1083 | 14 | 31 | 78 | 1205 | 1232 |
| save.high | 1081 | 14 | 31 | 104 | 1231 | 1232 |
| derive.LineTotal | 1293 | 15 | 31 | 78 | 1417 | 1444 |
| derive.Vat | 1269 | 16 | 31 | 79 | 1396 | 1423 |
| derive.Country | 1303 | 16 | 31 | 80 | 1430 | 1463 |
| derive.OrderDay | 1309 | 14 | 31 | 78 | 1433 | 1465 |
| derive.Size | 1347 | 15 | 31 | 80 | 1473 | 1506 |
| split.rejected | 1285 | 14 | 31 | 81 | 1411 | 1444 |
| split.good | 1291 | 15 | 31 | 79 | 1416 | 1444 |
| changed.high | 1091 | 20 | 34 | 69 | 1214 | 1218 |
| rejects.path | 1095 | 14 | 31 | 70 | 1209 | 1213 |
| save.high | 1089 | 18 | 32 | 71 | 1209 | 1211 |

GitHub, Linux, run 2:

| Changed | Compile and its start | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 2206 | 34 | 50 | 119 | 2409 | 2465 |
| derive.Vat | 2168 | 23 | 50 | 120 | 2361 | 2416 |
| derive.Country | 2154 | 29 | 50 | 121 | 2354 | 2416 |
| derive.OrderDay | 2139 | 28 | 51 | 120 | 2338 | 2397 |
| derive.Size | 2158 | 29 | 49 | 121 | 2357 | 2419 |
| split.rejected | 2140 | 29 | 51 | 122 | 2343 | 2404 |
| split.good | 2128 | 23 | 50 | 122 | 2323 | 2380 |
| changed.high | 1812 | 23 | 51 | 119 | 2005 | 2046 |
| rejects.path | 1822 | 31 | 51 | 121 | 2025 | 2066 |
| save.high | 1824 | 24 | 50 | 159 | 2056 | 2059 |
| derive.LineTotal | 2138 | 25 | 51 | 121 | 2335 | 2378 |
| derive.Vat | 2173 | 24 | 50 | 121 | 2368 | 2415 |
| derive.Country | 2206 | 25 | 50 | 119 | 2400 | 2451 |
| derive.OrderDay | 2178 | 24 | 53 | 122 | 2378 | 2428 |
| derive.Size | 2245 | 23 | 50 | 125 | 2443 | 2496 |
| split.rejected | 2177 | 29 | 49 | 123 | 2378 | 2435 |
| split.good | 2187 | 31 | 51 | 121 | 2390 | 2433 |
| changed.high | 1781 | 31 | 50 | 108 | 1970 | 1976 |
| rejects.path | 1794 | 23 | 51 | 106 | 1974 | 1980 |
| save.high | 1796 | 23 | 50 | 114 | 1983 | 1985 |

GitHub, Linux, run 3:

| Changed | Compile and its start | Execution starts | Loads | Runs | First row | Graph ended |
| --- | --- | --- | --- | --- | --- | --- |
| derive.LineTotal | 1639 | 22 | 40 | 231 | 1932 | 2030 |
| derive.Vat | 1655 | 19 | 40 | 98 | 1812 | 1856 |
| derive.Country | 1608 | 23 | 38 | 134 | 1803 | 1866 |
| derive.OrderDay | 1600 | 22 | 39 | 270 | 1931 | 1982 |
| derive.Size | 1614 | 20 | 38 | 248 | 1919 | 2124 |
| split.rejected | 1603 | 19 | 38 | 95 | 1755 | 1803 |
| split.good | 1578 | 19 | 38 | 97 | 1731 | 1776 |
| changed.high | 1351 | 23 | 38 | 94 | 1505 | 1538 |
| rejects.path | 1338 | 18 | 37 | 91 | 1484 | 1517 |
| save.high | 1335 | 23 | 39 | 123 | 1520 | 1521 |
| derive.LineTotal | 1592 | 20 | 38 | 99 | 1748 | 1782 |
| derive.Vat | 1629 | 19 | 38 | 93 | 1779 | 1812 |
| derive.Country | 1617 | 22 | 37 | 93 | 1769 | 1809 |
| derive.OrderDay | 1615 | 18 | 37 | 163 | 1834 | 1875 |
| derive.Size | 1656 | 23 | 40 | 95 | 1814 | 1855 |
| split.rejected | 1607 | 20 | 41 | 95 | 1762 | 1803 |
| split.good | 1626 | 24 | 39 | 100 | 1788 | 1824 |
| changed.high | 1357 | 23 | 39 | 85 | 1505 | 1510 |
| rejects.path | 1348 | 18 | 38 | 83 | 1487 | 1491 |
| save.high | 1340 | 20 | 37 | 85 | 1482 | 1484 |

## A mistake comes back

| Run | The ten mistakes, in the order of the test |
| --- | --- |
| PC, run 1 | 594, 603, 598, 574, 575, 607, 604, 544, 566, 543 |
| PC, run 2 | 604, 598, 593, 565, 573, 593, 591, 551, 548, 529 |
| PC, run 3 | 603, 597, 600, 583, 569, 594, 602, 559, 545, 537 |
| PC, run 4 | 622, 616, 608, 577, 594, 603, 615, 552, 552, 536 |
| PC, run 5 | 614, 612, 602, 579, 574, 598, 603, 546, 549, 527 |
| GitHub, Windows, run 1 | 958, 1284, 1040, 913, 967, 950, 948, 859, 861, 833 |
| GitHub, Windows, run 2 | 791, 792, 796, 781, 755, 797, 795, 704, 726, 706 |
| GitHub, Windows, run 3 | 693, 675, 692, 649, 634, 705, 666, 600, 615, 586 |
| GitHub, Linux, run 1 | 609, 606, 599, 584, 575, 599, 609, 548, 543, 522 |
| GitHub, Linux, run 2 | 1002, 1008, 992, 935, 938, 992, 993, 881, 879, 852 |
| GitHub, Linux, run 3 | 772, 774, 752, 706, 707, 739, 742, 651, 660, 639 |

## After a pause

One change each. The first was only a try of the script, after a shorter pause.

| Pause, minutes | Compiler starts | Compiles | Execution starts | Loads | Runs | First row | Cores busy before and after |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 7.4 | 87 | 623 | 50 | 34 | 92 | 885 | 10 % and 9 % |
| 10 | 91 | 637 | 50 | 34 | 94 | 906 | 29 % and 32 % |
| 22.6 | 132 | 1158 | 93 | 49 | 151 | 1583 | 60 % and 58 % |
| 22 | 91 | 873 | 56 | 36 | 110 | 1165 | 16 % and 22 % |
| 12.1 | 89 | 827 | 51 | 33 | 105 | 1106 | 17 % and 19 % |
| 10.3 | 86 | 821 | 53 | 39 | 110 | 1109 | 22 % and 33 % |
| 10 | 98 | 977 | 60 | 41 | 123 | 1300 | 67 % and 68 % |
| 11.2 | 81 | 619 | 50 | 40 | 89 | 879 | 20 % and 13 % |
| 11.3 | 92 | 865 | 57 | 39 | 109 | 1161 | 13 % and 14 % |

The command for the restart was tried once without a restart, to see that it works. Its five changes took 878, 835, 837, 842 and
833 ms to the first row. That is not a result for the restart.
