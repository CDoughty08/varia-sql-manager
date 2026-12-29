-- The test table of the three tasks. Only for a scratch database, and tasks/drop-table.sql takes it away again.
IF DB_NAME() NOT LIKE N'VariaScratch[_]%' THROW 50000, N'This is not a scratch database.', 1;
CREATE TABLE dbo.Orders (
    OrderId int IDENTITY(1, 1) NOT NULL PRIMARY KEY,
    OrderNo nvarchar(20) NOT NULL UNIQUE,
    CustomerId int NOT NULL,
    Amount decimal(12, 2) NOT NULL,
    Region nvarchar(40) NULL,
    LoadedAt datetime2(0) NOT NULL DEFAULT SYSUTCDATETIME(),
    AmountWithTax AS Amount * 1.25,
    Version rowversion
);
