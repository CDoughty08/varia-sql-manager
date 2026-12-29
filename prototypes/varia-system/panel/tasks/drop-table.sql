-- Takes away what tasks/make-table.sql made.
IF DB_NAME() NOT LIKE N'VariaScratch[_]%' THROW 50000, N'This is not a scratch database.', 1;
DROP TABLE dbo.Orders;
